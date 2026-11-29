'use strict';
const fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');

function createAiStore({dataDir,safeStorage}){
  const file=path.join(dataDir,'ai-config.enc');
  const available=()=>safeStorage?.isEncryptionAvailable()&&safeStorage.getSelectedStorageBackend?.()!=='basic_text';
  return {
    load(){
      if(!fs.existsSync(file))return null;
      if(!available())throw Error('系统安全存储不可用，无法读取 AI 配置');
      let fd;
      try{
        fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
        const stat=fs.fstatSync(fd);if(!stat.isFile()||stat.nlink!==1||stat.size>32768)throw Error();
        const value=JSON.parse(safeStorage.decryptString(fs.readFileSync(fd)));
        if(value.version!==1||!value.connection||typeof value.connection.apiKey!=='string')throw Error();
        return value.connection;
      }catch{throw Error('AI 配置无法解密或已损坏，原文件已保留');}
      finally{if(fd!==undefined)fs.closeSync(fd);}
    },
    save(connection){
      if(!available())throw Error('系统安全存储不可用，AI 密钥未保存');
      // 每次使用独立的临时文件名：上次保存中途崩溃留下的临时文件不会让之后的保存永久失败。
      const temporary=file+'.'+randomUUID()+'.tmp';let fd,created=false;
      try{
        const encrypted=safeStorage.encryptString(JSON.stringify({version:1,connection}));
        fs.mkdirSync(dataDir,{recursive:true,mode:0o700});
        fd=fs.openSync(temporary,'wx',0o600);created=true;
        fs.writeFileSync(fd,encrypted);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
        fs.renameSync(temporary,file);created=false;
        try{fs.unlinkSync(file+'.tmp');}catch{} // 清理旧版本固定名称的残留临时文件
      }catch{throw Error('AI 配置保存失败，已保留上次有效配置');}
      finally{if(fd!==undefined)fs.closeSync(fd);if(created)try{fs.unlinkSync(temporary);}catch{}}
    },
    clear(){try{fs.unlinkSync(file);}catch(error){if(error.code!=='ENOENT')throw Error('AI 配置清除失败，原配置已保留');}}
  };
}
module.exports={createAiStore};
