// Android microphone order, dictation capture gate and crash report body and route choice (MicOrder.java, CaptureGate.java, CrashTrace.java, Routes.java) on a host JVM. Needs JDK 11+ (`javac`, `java`).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const work=fs.mkdtempSync(path.join(os.tmpdir(),'nuttype-mic-java-'));
try{
  const run=(command,args)=>{const result=spawnSync(command,args,{encoding:'utf8'});if(result.error||result.status!==0)throw new Error(`${command} failed:\n${result.error?.message??''}${result.stdout}${result.stderr}`);return result.stdout;};
  run('javac',['-proc:none','-encoding','UTF-8','-source','11','-target','11','-Xlint:-options','-d',work,'mobile/android/src/com/squarrel/nuttype/MicOrder.java','mobile/android/src/com/squarrel/nuttype/CaptureGate.java','mobile/android/src/com/squarrel/nuttype/CrashTrace.java','mobile/android/src/com/squarrel/nuttype/Routes.java','test/MicOrderCheck.java','test/CaptureGateCheck.java','test/CrashTraceCheck.java','test/RoutesCheck.java']);
  for(const check of ['MicOrderCheck','CaptureGateCheck','CrashTraceCheck','RoutesCheck'])process.stdout.write(run('java',['-cp',work,`com.squarrel.nuttype.${check}`]));
}finally{fs.rmSync(work,{recursive:true,force:true});}
