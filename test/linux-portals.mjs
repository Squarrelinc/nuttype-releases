import { LinuxDesktop } from '../src/platform/linux.mjs';
const desktop=new LinuxDesktop();
const request=desktop.request.bind(desktop);desktop.request=async(...args)=>{console.log(`${args[1]} requested`);const result=await request(...args);console.log(`${args[1]} complete`);return result;};
try{await desktop.start({dictate:'CTRL+ALT+J',toggle:'CTRL+ALT+K'});const result=await desktop.request(desktop.shortcuts,'ListShortcuts',[desktop.shortcutSession]);console.log(JSON.stringify({portal:'GlobalShortcuts',available:desktop.available,shortcuts:result.shortcuts.value.map(x=>x[0])}));}
finally{await desktop.close();}
