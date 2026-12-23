'use strict';
const fs=require('node:fs');
const {createHash,randomUUID}=require('node:crypto');
const os=require('node:os');
const path=require('node:path');

function isolate(state,{legacy=false}={}) {
  // 旧连接可能续接过共享桌面对话。保留加密原记录，但不再恢复或投递这些内容。
  if(legacy) {
    const {clients,bindings,jobs,outbox}=state;
    state.previousWorkspace={clients,bindings,jobs,outbox};
  }
  return Object.assign(state,{isolated:true,projects:[],clients:[],bindings:{},jobs:[],outbox:[]});
}
function directory(value) {
  if(typeof value==='string'&&path.isAbsolute(value)) {
    try {if(fs.statSync(value).isDirectory())return fs.realpathSync(value);}catch{}
  }
  throw Error('请填写已存在的项目或配置目录绝对路径。');
}
function projectsFor(value) {
  if(!Array.isArray(value))throw Error('请设置副微信的绑定项目。');
  return [...new Set(value.map(directory))];
}
function checkProject(projects,cwd) {
  if(!projects.includes(cwd)||directory(cwd)!==cwd)throw Error('请重新选择本微信已绑定的项目。');
}
function homeKey(value) {
  try{return fs.realpathSync(value);}catch{return path.resolve(value);}
}
function checkHomes(records,record,clients) {
  const isolated=record.state.isolated;
  const defaults=[path.join(os.homedir(),'.codex'),process.env.CODEX_HOME].filter(Boolean);
  const reserved=new Set((isolated?defaults:[]).map(homeKey));
  for(const other of records)if(other!==record) {
    if(other.workspace)reserved.add(other.workspace.home);
    for(const client of other.state.clients)if(client.backend==='codex'&&client.configHome)reserved.add(homeKey(client.configHome));
  }
  for(const client of clients) {
    if(isolated&&client.enabled) {
      if(client.backend!=='codex')throw Error('副微信只能使用 Codex。');
      if(!client.configHome) {
        if(!record.workspace)throw Error('当前无法创建默认工作目录，请指定单独的 Codex 配置目录。');
        continue;
      }
      if(directory(client.configHome)!==client.configHome)throw Error('请使用 Codex 配置目录的真实路径。');
    }
    if(client.backend==='codex'&&client.configHome&&reserved.has(homeKey(client.configHome)))throw Error('请使用独立的 Codex 配置目录，不能与本机默认或其他微信共用。');
  }
}


// 目录按稳定连接 ID 分配，不受备注、扫码 token 或切换管理账号影响。
function workspaceFor(dataDir,id) {
  const key=createHash('sha256').update(id).digest('hex').slice(0,24);
  const root=path.join(fs.realpathSync(dataDir),'wechat-workspaces',key);
  return {root,project:path.join(root,'project'),home:path.join(root,'codex')};
}
function privateDirectory(dir) {
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  if(directory(dir)!==dir)throw Error('副微信工作目录不能指向其他位置。');
}
function provision(state,workspace) {
  if(!state.projects.length) {
    privateDirectory(workspace.project);
    state.projects=[workspace.project];
  }
  if(!state.clients.length)state.clients=[{id:'fixed-codex',name:'Codex',enabled:true,backend:'codex',configHome:'',profile:'',binary:''}];
}
function sharedModelConfig(source,profile) {
  const {parse,stringify}=require('smol-toml');
  const file=path.join(source,'config.toml'),config=fs.existsSync(file)?parse(fs.readFileSync(file,'utf8')):{};
  const selected=profile||config.profile;
  const overrides=selected?config.profiles?.[selected]:{};
  if(!overrides)throw Error('Codex profile 不存在');
  // 只选模型相关字段，不复制主号的指令、项目、插件、工具和历史。
  const result={};
  for(const key of ['model','model_provider','model_reasoning_effort','model_reasoning_summary','model_verbosity','service_tier','model_context_window','model_auto_compact_token_limit','openai_base_url','cli_auth_credentials_store']) {
    const value=overrides[key]??config[key];
    if(value!==undefined)result[key]=value;
  }
  const provider=result.model_provider;
  if(provider&&config.model_providers?.[provider])result.model_providers={[provider]:config.model_providers[provider]};
  return stringify(result);
}
function prepareSharedClient(workspace,records,client) {
  const primary=records.find(record=>!record.state.isolated)?.state.clients.find(c=>c.enabled&&c.backend==='codex');
  if(!primary)throw Error('主微信没有启用 Codex，请检查主号设置或为副号指定独立配置目录。');
  const source=primary.configHome||process.env.CODEX_HOME||path.join(os.homedir(),'.codex');
  const {home}=workspace;
  if(homeKey(source)===home)throw Error('主微信不能使用副微信的托管目录。');
  try {
    privateDirectory(home);
    const config=sharedModelConfig(source,client.profile||primary.profile);
    // 引用原登录文件，登录刷新后仍从主号读取。绝不把令牌内容写入连接记录。
    const auth=path.join(source,'auth.json'),link=path.join(home,'auth.json');
    const old=fs.lstatSync(link,{throwIfNoEntry:false});
    if(old&&!old.isSymbolicLink())throw Error('登录文件冲突');
    if(!old||fs.readlinkSync(link)!==auth) {
      const temp=link+'.'+randomUUID();
      fs.symlinkSync(auth,temp);fs.renameSync(temp,link);
    }
    const file=path.join(home,'config.toml');
    const temp=file+'.'+randomUUID();
    fs.writeFileSync(temp,config,{flag:'wx',mode:0o600});fs.renameSync(temp,file);
    return {...client,configHome:home,binary:client.binary||primary.binary,profile:''};
  }catch{throw Error('无法沿用主微信的 Codex 配置，请检查登录、模型配置及目录权限。');}
}
module.exports={isolate,projectsFor,checkProject,checkHomes,workspaceFor,provision,prepareSharedClient};
