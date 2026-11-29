'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {readReportEnvironment}=require('../src/reports/environment.cjs');
test('report environment reads local config with process precedence and exposes only the archive directory',t=>{
  const rootDir=fs.mkdtempSync(path.join(os.tmpdir(),'report-env-'));t.after(()=>fs.rmSync(rootDir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(rootDir,'.env'),'WHALE_REPORT_OBSIDIAN_DIR="/workspace/note/Dd work report"\nWHALE_REPORT_JENKINS_TOKEN=local-secret\nWHALE_REPORT_JENKINS_USERNAME=local-user\n');
  const before=JSON.stringify(process.env);
  assert.deepEqual(readReportEnvironment({rootDir,env:{}}),{archiveDir:'/workspace/note/Dd work report'});
  const env={WHALE_REPORT_OBSIDIAN_DIR:' /process/archive ',WHALE_REPORT_JENKINS_TOKEN:'process-secret'};
  assert.deepEqual(readReportEnvironment({rootDir,env}),{archiveDir:'/process/archive'});
  assert.deepEqual(env,{WHALE_REPORT_OBSIDIAN_DIR:' /process/archive ',WHALE_REPORT_JENKINS_TOKEN:'process-secret'});assert.ok(JSON.stringify(process.env)===before,'process environment unchanged');
});
