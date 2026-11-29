'use strict';
const fs=require('node:fs'),path=require('node:path'),{parseEnv}=require('node:util');
function readReportEnvironment({rootDir=path.resolve(__dirname,'../..'),env=process.env}={}){
  let local={};try{local=parseEnv(fs.readFileSync(path.join(rootDir,'.env'),'utf8'));}catch(error){if(error.code!=='ENOENT')throw Error('工作报告环境配置无法读取');}
  const value=name=>(env[name]??local[name]??'').trim();
  return {archiveDir:value('WHALE_REPORT_OBSIDIAN_DIR')};
}
module.exports={readReportEnvironment};
