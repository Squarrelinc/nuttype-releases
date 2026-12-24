// Text through IBus, for KDE Wayland text fields whose keys IBus takes (LinuxDesktop.inputMethod). NutType joins IBus as
// an input source, inserts the text as an input method does (no key, no clipboard), then switches back to the user's.
import dbus from 'dbus-next';
import fs from 'node:fs';
import path from 'node:path';

const IBUS={destination:'org.freedesktop.IBus',path:'/org/freedesktop/IBus',interface:'org.freedesktop.IBus'},PROPS='org.freedesktop.DBus.Properties';
const NAME='nuttype',ENGINE='/com/squarrel/nuttype/Engine',v=(signature,value)=>new dbus.Variant(signature,value);
// IBus objects as they go over D-Bus (ibusserializable.c): type name, attachments, then the fields.
const words=text=>v('(sa{sv}sv)',['IBusText',{},text,v('(sa{sv}av)',['IBusAttrList',{},[]])]);
const DESC=v('(sa{sv}ssssssssusssssss)',['IBusEngineDesc',{},NAME,'NutType','','other','','','','default',0,'','','','','','','']);
const COMPONENT=v('(sa{sv}ssssssssavav)',['IBusComponent',{},'com.squarrel.nuttype.IBus','NutType','','','','','','',[],[DESC]]);
const failure=text=>new Error(`IBus ${text}. Transcript saved; use Copy.`),pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// Longest wait for a late answer (back). trouble: what the user must hear even after Cancel (main).
const LATE=60000,trouble=(text,more)=>Object.assign(new Error(text+more),{trouble:more});
const STUCK='IBus did not confirm the switch back to your input source: check it, and pick it again if needed.';

// The address the running IBus daemon wrote for this machine and Wayland session (ibus_get_socket_path). Local sockets
// only: D-Bus addresses can also name a TCP host or a program to run.
const machineId=()=>{for(const file of ['/var/lib/dbus/machine-id','/etc/machine-id'])try{return fs.readFileSync(file,'utf8').trim();}catch{}return '';};
export function ibusAddress(env=process.env,machine=machineId()){
  const local=address=>{if(/^unix:(path|abstract)=[^;]+$/.test(address??''))return address;throw failure('is not running');};
  if(env.IBUS_ADDRESS)return local(env.IBUS_ADDRESS);
  const file=path.join(env.XDG_CONFIG_HOME||path.join(env.HOME??'','.config'),'ibus/bus',`${machine}-unix-${env.WAYLAND_DISPLAY||'wayland-0'}`);
  let text='';try{text=fs.readFileSync(file,'utf8');process.kill(Number(/^IBUS_DAEMON_PID=([1-9]\d*)$/m.exec(text)[1]),0);}catch{throw failure('is not running');}
  return local(/^IBUS_ADDRESS=(.+)$/m.exec(text)?.[1]);
}

// One connection, made at the first insert and kept: when a connection that joined as a source closes, IBus drops the
// user's source too (check_global_engine), so leave() sets it again. A NutType that is killed cannot: the user then
// picks the source again. A slow answer never closes it; a new address (each IBus start has its own) means a new IBus.
export function joinIBus({address=ibusAddress,connect=busAddress=>dbus.sessionBus({busAddress}),limit=2000}={}){
  let bus,joined,registered,last,enabled=()=>{};
  const timed=(promise,ms=limit)=>{let timer;return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(failure('did not answer')),ms);})]).finally(()=>clearTimeout(timer));};
  const call=(member,signature='',body=[],{on=bus,iface=IBUS.interface,ms}={})=>timed(on.call(new dbus.Message({...IBUS,interface:iface,member,signature,body})),ms);
  const source=async(options={})=>(await call('Get','ss',[IBUS.interface,'GlobalEngine'],{...options,iface:PROPS})).body[0].value.value[2];
  const select=(name,options)=>call('SetGlobalEngine','s',[name],options);
  const open=()=>{const on=connect(joined);on.on('error',()=>{});return on;}; // a lost connection shows as no answer
  const ours=error=>/^IBus /.test(error.message);
  function join(){
    joined=address();bus=open();registered=false;
    bus.addMethodHandler(message=>{
      const answer=(signature='',body=[])=>{bus.send(dbus.Message.newMethodReturn(message,signature,body));return true;};
      if(message.interface==='org.freedesktop.IBus.Factory'&&message.member==='CreateEngine')return answer('o',[ENGINE]);
      if(message.path!==ENGINE)return false;
      if(message.interface===PROPS)return message.member==='GetAll'?answer('a{sv}',[{}]):message.member==='Get'?answer('v',[v('b',false)]):answer();
      if(message.member==='ProcessKeyEvent')return answer('b',[false]); // the user's own keys pass through
      if(message.member==='Enable')enabled();
      return answer();
    });
  }
  // The user's source now. NutType's own (a switch back that failed) or none (IBus dropped it): the last one known, set again.
  async function users(){
    let now;try{now=await source();}catch(error){if(ours(error))throw error;}
    if(now&&now!==NAME)return last=now;
    if(!last)throw failure('has no input source selected; pick one first');
    if(!now)await select(last);
    return last;
  }
  // Back to the user's source once IBus says NutType still is the source. false: they picked another meanwhile, which
  // stays. IBus slow: rejects in time, and its late answer still decides.
  function back(user){
    const settled=(async()=>{
      let now;try{now=await source({ms:LATE});}catch(error){if(ours(error))throw error;}
      if(now&&now!==NAME){last=now;return false;}
      await select(user);return now===NAME;
    })();
    settled.catch(()=>{});return timed(settled);
  }
  async function leave(){
    if(!bus)return;
    const old=bus;bus=undefined;let next;
    // IBus's panel looks the source up after each change, and crashes when the close below has cleared it by then: 6 of
    // 320 quits right after an insert on a busy computer, none with this wait.
    await pause(200);
    try{const now=await source({on:old,ms:Math.min(limit,500)});if(now!==NAME)last=now;}catch{}
    try{if(last)next=open();}catch{}
    old.disconnect();if(!next)return;
    // Only once IBus has dropped it: setting it earlier changes nothing.
    try{for(let i=0;i<50&&await source({on:next}).then(()=>true,ours);i++)await pause(10);await select(last,{on:next});}catch{}
    next.disconnect();
  }
  return {
    leave,
    // work(commit,holds) runs while NutType is the source: commit(text) puts text at the cursor; holds() asks IBus
    // whether NutType still is the source.
    async insert(work){
      let user;
      try{
        if(bus&&address()!==joined){bus.disconnect();bus=undefined;}
        if(!bus)join();
        // The user's source first: once registered, closing the connection clears it, so leave() must know it.
        user=await users();
        if(!registered){await call('RegisterComponent','v',[COMPONENT]);registered=true;}
      }catch(error){throw ours(error)?error:failure(`refused (${error.message})`);}
      const on=new Promise(resolve=>{enabled=resolve;});let kept,switched=false;
      try{
        try{await select(NAME);switched=true;await timed(on);}catch(error){throw ours(error)?error:failure(`refused (${error.message})`);}
        await work(text=>bus.send(dbus.Message.newSignal(ENGINE,'org.freedesktop.IBus.Engine','CommitText','v',[words(text)])),async()=>await source().catch(error=>{if(ours(error))throw error;})===NAME);
      }catch(error){
        // A switch still on its way may finish later: the user's source is set right behind it, whatever IBus says now.
        try{await (switched?back(user):select(user));}catch{throw trouble(error.message,` ${STUCK}`);}
        throw error;
      }
      // Asked after the text on the same connection: still the source then means IBus took all of it.
      try{kept=await back(user);}catch{throw trouble('',`Some text may be missing (transcript saved). ${STUCK}`);}
      if(!kept)throw new Error('The input source changed while NutType inserted text, so some may be missing. Transcript saved.');
    },
  };
}
