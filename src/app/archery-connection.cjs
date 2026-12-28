'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {parse}=require('smol-toml');
const {gitlabUrl}=require('../reports/model.cjs');
const {readArcheryConfig}=require('../channels/archery-mcp.cjs');
// 仅保存全局配置文件路径；每次操作重新读取，账号、密码和启动命令不进入界面或本机设置。
function createArcheryConnection({dataDir,home=process.env.CODEX_HOME||path.join(os.homedir(),'.codex'),readConfig=readArcheryConfig}={}){
  const file=path.join(dataDir,'archery-connection.json'),defaultFile=path.join(home,'config.toml');
  let configFile=defaultFile,loadError='';
  try{
    if(fs.existsSync(file)){
      const saved=JSON.parse(fs.readFileSync(file,'utf8'));
      if(typeof saved.configFile!=='string'||!path.isAbsolute(saved.configFile))throw Error();
      configFile=saved.configFile;
    }
  // 来源损坏时停止连接，避免静默回退默认目录而连接到另一个 Archery 账号。
  }catch{loadError='Archery 配置来源无法读取，请重新选择并保存配置文件。';}
  function read({orderType}={}){if(loadError)throw Error(loadError);return readConfig({configFile,orderType});}
  // GitLab 凭据独立于 MCP 子进程环境和工作报告，解析错误不向页面传递 TOML 原文。
  function readGitlab(){
    if(loadError)throw Error(loadError);
    let config;
    try{
      const info=fs.statSync(configFile);
      if(!info.isFile()||info.size>1024*1024)throw Error();
      if(process.platform!=='win32'&&(info.uid!==process.getuid()||(info.mode&0o077)))throw Error();
      config=parse(fs.readFileSync(configFile,'utf8')).gitlab;
    }catch{throw Error('无法读取工单列表配置，请检查 TOML 格式和文件权限（仅本人可读写）。');}
    const {url,username,api_key:token}=config||{};
    if(typeof username!=='string'||!username.trim()||typeof token!=='string'||!/^\S{1,8192}$/.test(token))
      throw Error('请在工单列表配置文件的 [gitlab] 中填写 url、username 和 api_key。');
    return {url:gitlabUrl(url),username:username.trim(),token,...(config.feishu?{feishu:config.feishu}:{})};
  }
  function snapshot(orderType){
    let config,error=loadError;
    if(!error)try{config=read({orderType});}catch(cause){error=cause.archeryConfig?cause.message:'无法读取 Archery 配置，请检查文件。';}
    // 快照仅暴露路径、校验说明与工具权限，不返回启动参数和环境变量。
    return {configFile,defaultFile,valid:Boolean(config),error,permissions:config?{detail:config.canDetail,approve:config.canApprove,reject:config.canReject,execute:config.canExecute}:null};
  }
  function save(value){
    if(typeof value!=='string'||!path.isAbsolute(value)||path.extname(value).toLowerCase()!=='.toml')throw Error('请选择全局 MCP 配置（.toml）文件的绝对路径。');
    // 先读取校验，再原子保存路径，配置源文件保持只读。
    readConfig({configFile:value});
    try{
      fs.writeFileSync(file+'.tmp',JSON.stringify({configFile:value}),{mode:0o600});fs.renameSync(file+'.tmp',file);
    }catch{throw Error('配置路径保存失败，原配置保留。');}
    configFile=value;loadError='';return snapshot();
  }
  return {read,readGitlab,snapshot,save};
}
module.exports={createArcheryConnection};
