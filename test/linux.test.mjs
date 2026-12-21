import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LinuxDesktop } from '../src/platform/linux.mjs';
import { kwinDock } from '../src/platform/kwin.mjs';
import { fakeWindow, queryBus } from './kwin-fakes.mjs';
import { fakeKlipper } from './klipper-fakes.mjs';
test('portal session requests supply both tokens and subscribe before method call',async()=>{
  const response=new EventEmitter();let options;
  const bus={name:':1.42',getProxyObject:async()=>({getInterface:()=>response})};
  const iface={CreateSession:async value=>{options=value;assert.equal(response.listenerCount('Response'),1);response.emit('Response',0,{session_handle:{value:'/session/test'}});}};
  const result=await LinuxDesktop.prototype.request.call({bus},iface,'CreateSession');
  assert.match(options.handle_token.value,/^nuttype_[a-f0-9]+$/);assert.match(options.session_handle_token.value,/^nuttype_[a-f0-9]+_session$/);assert.equal(result.session_handle.value,'/session/test');
});

// A LinuxDesktop without a session bus: portal calls go to the fakes given.
function desktopWith(fields){
  const desktop=Object.assign(Object.create(LinuxDesktop.prototype),{closed:[]},fields);
  desktop.signals=new EventEmitter();
  desktop.bus={getProxyObject:async(_name,handle)=>({getInterface:()=>({Close:async()=>{desktop.closed.push(handle);},on:(name,listener)=>desktop.signals.on(`${handle} ${name}`,listener)})})};
  return desktop;
}
const EDITOR={id:'{0b3e6c1a-1111-4222-8333-444455556666}',pid:5,app:'org.example.Editor',title:'notes.txt'};
const CHAT={id:'{0b3e6c1a-1111-4222-8333-777777777777}',pid:6,app:'org.example.Chat',title:'chat'};
// KDE fake: activeWindow asks "KWin" (here: the variable) each time; keys records Ctrl (29) and V (47); onKey may move focus.
function kde(state,onKey=()=>{}){
  const keys=[];
  const desktop=desktopWith({activeWindow:async()=>{if(state.fail)throw new Error('KWin did not answer.');return state.active;},remoteSession:'/session/1',
    remote:{NotifyKeyboardKeycode:async(_s,_o,code,down)=>{keys.push([code,down]);onKey(code,down);}}});
  return {desktop,keys};
}

test('KDE: context names the window KWin reports now; paste refuses once the active window changed, as on Windows',async()=>{
  const state={active:EDITOR},{desktop,keys}=kde(state);
  const context=await desktop.context();
  assert.deepEqual(context,{app:'org.example.Editor',title:'notes.txt',window:EDITOR.id,nativeContext:true});
  state.active=CHAT;await assert.rejects(desktop.paste(context),/^Error: Target changed\. Transcript saved\.$/);assert.deepEqual(keys,[]);
  // No active window: refused.
  state.active={id:'',pid:0,app:'',title:''};assert.equal((await desktop.context()).window,'0');await assert.rejects(desktop.paste(context),/Target changed/);
  // KWin does not answer (gone, replaced, bus lost): context unverified, paste refused, never a stale target.
  state.fail=true;assert.equal((await desktop.context()).nativeContext,false);await assert.rejects(desktop.paste(context),/Cannot confirm the target window: KWin did not answer\./);
  // Same window: Ctrl+V through the portal session.
  state.fail=false;state.active=EDITOR;await desktop.paste(context);
  assert.deepEqual(keys,[[29,1],[47,1],[47,0],[29,0]]);
});

test('KDE: focus moving while Ctrl goes down stops before V; Ctrl is still released',async()=>{
  const state={active:EDITOR},{desktop,keys}=kde(state,(code,down)=>{if(code===29&&down)state.active=CHAT;});
  const context=await desktop.context();
  await assert.rejects(desktop.paste(context),/Target changed/);
  assert.deepEqual(keys,[[29,1],[29,0]]);
});

test('KDE: a title that turns sensitive after recording started is checked again before paste',async()=>{
  const state={active:EDITOR},{desktop,keys}=kde(state),blocked=w=>/password/i.test(`${w.app} ${w.title}`);
  const context=await desktop.context();
  state.active={...EDITOR,title:'Password manager'};
  await assert.rejects(desktop.paste(context,blocked),/sensitive/);assert.deepEqual(keys,[]);
  state.active=EDITOR;await desktop.paste(context,blocked);assert.equal(keys.length,4);
});

test('Other Wayland desktops: context unverified as before; paste needs the permission',async()=>{
  const desktop=desktopWith({});const context=await desktop.context();
  assert.deepEqual([context.window,context.nativeContext],['wayland-focus',false]);
  await assert.rejects(desktop.paste(context),/Enable desktop input permission/);
  await assert.rejects(desktop.paste({window:EDITOR.id}),/Target changed/);
});

// Fake RemoteDesktop portal: version, devices granted, the next restore token, and an optional gate before Start answers.
function portal(t,overrides={}){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nuttype-linux-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const p={persist:true,version:2,sessions:0,next:'token-1',devices:1,selected:[],start:async()=>{},...overrides};
  p.desktop=desktopWith({persist:p.persist,tokenFile:path.join(dir,'linux-input.json'),remote:{},props:{Get:async(iface,name)=>{assert.deepEqual([iface,name],['org.freedesktop.portal.RemoteDesktop','version']);return {value:p.version};}},
    request:async(_iface,method,args,options)=>{
      if(method==='CreateSession')return {session_handle:{value:`/session/${++p.sessions}`}};
      if(method==='SelectDevices'){p.selected.push(Object.fromEntries(Object.entries(options).map(([k,v])=>[k,v.value])));return {};}
      await p.start(args[0]);
      return {devices:{value:p.devices},...(p.next?{restore_token:{value:p.next}}:{})};
    }});
  return p;
}

test('input permission persists: restore token saved privately, reused once, replaced, and unused when the portal cannot persist',async t=>{
  const p=portal(t),{desktop}=p,tokenFile=desktop.tokenFile;
  assert.equal(desktop.readToken(),undefined);
  await desktop.enableInput();
  assert.deepEqual(p.selected.at(-1),{types:1,persist_mode:2});assert.equal(desktop.remoteSession,'/session/1');
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile,'utf8')),{restoreToken:'token-1'});
  if(process.platform!=='win32')assert.equal(fs.statSync(tokenFile).mode&0o777,0o600);
  // Next start: the saved token restores the grant, and the portal's new token replaces it. The older session closes.
  p.next='token-2';await desktop.restoreInput();
  assert.deepEqual(p.selected.at(-1),{types:1,persist_mode:2,restore_token:'token-1'});assert.equal(desktop.readToken(),'token-2');
  assert.equal(desktop.remoteSession,'/session/2');assert.deepEqual(desktop.closed,['/session/1']);
  // Keyboard refused from Settings: the new session closes, the working one and the token stay.
  p.devices=0;await assert.rejects(desktop.enableInput(),/Keyboard permission not granted/);
  assert.equal(desktop.remoteSession,'/session/2');assert.deepEqual(desktop.closed,['/session/1','/session/3']);assert.equal(desktop.readToken(),'token-2');
  // Portal version 1: no persist options, nothing saved, and a token restore is refused before any prompt.
  fs.rmSync(tokenFile);p.version=1;p.devices=1;const before=p.sessions;await desktop.enableInput();
  assert.deepEqual(p.selected.at(-1),{types:1});assert.equal(fs.existsSync(tokenFile),false);
  await assert.rejects(desktop.enableInput('token-2'),/cannot restore/);assert.equal(p.sessions,before+1);
  // Bad stored values are ignored.
  for(const value of ['{"restoreToken":5}','{"restoreToken":""}',JSON.stringify({restoreToken:'x'.repeat(1025)}),'not json']){fs.writeFileSync(tokenFile,value);assert.equal(desktop.readToken(),undefined);}
});

test('restore at start: only a portal refusal forgets the token; a bus error or quit keeps it',async t=>{
  for(const [failure,kept] of [[Object.assign(new Error('Desktop permission declined. Use Copy transcript.'),{declined:true}),false],[new Error('Desktop permission request timed out.'),true],[new Error('Connection closed'),true]]){
    const p=portal(t,{start:async()=>{throw failure;}});p.desktop.saveToken('token-1');
    await p.desktop.restoreInput();
    assert.equal(p.desktop.readToken(),kept?'token-1':undefined,failure.message);assert.equal(p.desktop.remoteSession,undefined);
  }
  // Keyboard left out of the grant counts as a refusal.
  const p=portal(t,{devices:0});p.desktop.saveToken('token-1');await p.desktop.restoreInput();assert.equal(p.desktop.readToken(),undefined);
});

test('restore at start and a grant from Settings never overlap, and a late restore failure keeps the newer token',async t=>{
  let release;const gate=new Promise(resolve=>{release=resolve;}),order=[];
  const p=portal(t,{start:async session=>{order.push(`start ${session}`);if(session==='/session/1'){await gate;throw Object.assign(new Error('declined'),{declined:true});}}});
  p.desktop.saveToken('token-old');p.next='token-new';
  const restoring=p.desktop.restoreInput(),manual=p.desktop.enableInput();
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.deepEqual(order,['start /session/1'],'Settings waits for the restore: one portal dialog at a time');
  release();await restoring;await manual;
  assert.deepEqual(order,['start /session/1','start /session/2']);
  assert.equal(p.desktop.remoteSession,'/session/2');assert.equal(p.desktop.readToken(),'token-new');
});

// The real KWin query (src/platform/kwin.mjs) behind LinuxDesktop, on a fake KWin; keys records the window each key reached.
// events: unloads and keys in order, each key with the files still on disk and its time.
function kdeLive(t,options=()=>({})){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nuttype-linux-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const state={editor:fakeWindow(5,'notes.txt',800,600),chat:fakeWindow(6,'chat',800,600)};state.active=state.editor;
  const keys=[],events=[],given=options(state),unload=given.unload??(async()=>{});
  const bus=queryBus({active:()=>state.active,...given,unload:script=>{events.push('unload');return unload(script);}});
  const kwin=kwinDock({file:path.join(dir,'kwin-dock.js'),pid:9,bus,callLimit:5000});
  const desktop=desktopWith({activeWindow:kwin.query,remoteSession:'/session/1',remote:{NotifyKeyboardKeycode:async(_s,_o,code,down)=>{
    keys.push([code,down,state.active.caption]);events.push({code,down,files:fs.readdirSync(dir),at:performance.now()});}}});
  return {state,desktop,keys,events,bus};
}
// Replaces fs functions for one test; slow ones wait, as a busy disk would.
function patchFs(t,patches){const saved=patches.map(([object,name,fn])=>[object,name,object[name]]);for(const [object,name,fn] of patches)object[name]=fn(object[name]);t.after(()=>{for(const [object,name,fn] of saved)object[name]=fn;});}

test('KDE: a slow query-script unload never delays V; focus moving during that cleanup cannot catch the paste',async t=>{
  let unloads=0,keys;
  // The second query's unload (inside Ctrl) lasts until V is out (at most 2 s), then focus moves to the chat. A V that
  // waited for the unload would reach the chat. No fixed delay, so a slow runner cannot change the outcome.
  const vOut=()=>keys.some(([code,down])=>code===47&&down===0);
  const live=kdeLive(t,state=>({unload:async()=>{if(++unloads===2){for(let i=0;i<400&&!vOut();i++)await new Promise(resolve=>setTimeout(resolve,5));state.active=state.chat;}}}));
  const {desktop}=live;keys=live.keys;
  const context=await desktop.context();
  await desktop.paste(context);
  assert.deepEqual(keys,[[29,1,'notes.txt'],[47,1,'notes.txt'],[47,0,'notes.txt'],[29,0,'notes.txt']]);
});

test('KDE: KWin stalling while Ctrl is down: refused within about 500 ms, Ctrl released',async t=>{
  let runs=0;const {desktop,keys}=kdeLive(t,()=>({run:()=>++runs===3?'stall':undefined}));
  const context=await desktop.context(),start=performance.now();
  await assert.rejects(desktop.paste(context),/Cannot confirm the target window/);
  assert.ok(performance.now()-start<1500,`${performance.now()-start} ms`);
  assert.deepEqual(keys.map(([code,down])=>[code,down]),[[29,1],[29,0]]);
});

// Portal requests through the real request(): codes[method] is the portal's response code.
function realPortal(t,codes){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nuttype-linux-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const response=new EventEmitter(),desktop=desktopWith({persist:true,tokenFile:path.join(dir,'linux-input.json'),props:{Get:async()=>({value:2})}});
  desktop.bus={name:':1.42',getProxyObject:async(_name,handle)=>({getInterface:name=>name==='org.freedesktop.portal.Request'?Object.assign(response,{Close:async()=>{}}):{Close:async()=>{desktop.closed.push(handle);}}})};
  const answer=(method,data)=>async()=>{response.emit('Response',codes[method]??0,data);};
  desktop.remote={CreateSession:answer('CreateSession',{session_handle:{value:'/session/1'}}),SelectDevices:answer('SelectDevices',{}),Start:answer('Start',{devices:{value:1},restore_token:{value:'token-new'}})};
  return desktop;
}

test('portal response codes: only 1 (refused by the user) forgets the saved token; 2 (other failure) keeps it',async t=>{
  for(const [codes,token] of [[{CreateSession:2},'token-old'],[{Start:2},'token-old'],[{Start:1},undefined],[{},'token-new']]){
    const desktop=realPortal(t,codes);desktop.saveToken('token-old');
    await desktop.restoreInput();
    assert.equal(desktop.readToken(),token,JSON.stringify(codes));
  }
});

test('outside KDE Wayland the grant stays per session, as before: no persist, no token saved, no restore at start',async t=>{
  const p=portal(t,{persist:false}),{desktop}=p;
  fs.writeFileSync(desktop.tokenFile,JSON.stringify({restoreToken:'token-1'}));
  await desktop.restoreInput();assert.equal(p.sessions,0,'no restore attempted');
  fs.rmSync(desktop.tokenFile);await desktop.enableInput();
  assert.deepEqual(p.selected,[{types:1}]);assert.equal(fs.existsSync(desktop.tokenFile),false);
  await assert.rejects(desktop.enableInput('token-1'),/cannot restore/);
});

test('KDE: V goes out before the final check\'s cleanup starts (no file removal or unload in between)',async t=>{
  const {desktop,keys,events,bus}=kdeLive(t);
  await desktop.paste(await desktop.context());
  const v=events.findIndex(e=>e.code===47&&e.down===1),loads=bus.calls.filter(c=>c[0]==='loadScript');
  assert.equal(keys.length,4);assert.equal(loads.length,3);
  assert.ok(events[v].files.includes(path.basename(loads[2][1])),'the final query file is still on disk when V goes down');
  assert.ok(events.slice(0,v).filter(e=>e==='unload').length<=2,'the final query is not unloaded before V');
  await new Promise(resolve=>setTimeout(resolve,20));assert.equal(events.filter(e=>e==='unload').length,3);
});

test('KDE: a slow query-script write inside Ctrl is cut at 500 ms; Ctrl released',async t=>{
  let writes=0;const slow=()=>++writes===3;
  patchFs(t,[[fs.promises,'writeFile',write=>async(...args)=>{if(String(args[0]).includes('-query-')&&slow())await new Promise(resolve=>setTimeout(resolve,800));return write(...args);}],
    [fs,'writeFileSync',write=>(...args)=>{if(String(args[0]).includes('-query-')&&slow()){const end=Date.now()+800;while(Date.now()<end);}return write(...args);}]]);
  const {desktop,events}=kdeLive(t);
  await assert.rejects(desktop.paste(await desktop.context()),/Cannot confirm the target window/);
  const [down,up]=events.filter(e=>e.code===29);
  assert.deepEqual([down.down,up.down],[1,0]);assert.ok(up.at-down.at<700,`Ctrl held ${Math.round(up.at-down.at)} ms`);
  await new Promise(resolve=>setTimeout(resolve,400));
});

// KDE Wayland: the paste clipboard is Klipper's, on the session bus.
const WORDS='hello there';
function klipperDesktop(state,options){const klipper=fakeKlipper(options),{desktop,keys}=kde(state);desktop.bus.call=klipper.call;return {desktop,keys,klipper,board:desktop.clipboard};}
const sets=klipper=>klipper.calls.filter(([member])=>member==='setClipboardContents').map(([,text])=>text);

test('KDE paste clipboard: Klipper\'s text saved, the words set and checked, the earlier text put back while the words are still there',async()=>{
  const {klipper,board}=klipperDesktop({active:EDITOR});
  const saved=await board.save();assert.equal(saved,'earlier copy');
  await board.put(WORDS);assert.equal(klipper.contents,WORDS);
  assert.equal(await board.holds(WORDS),true);assert.equal(await board.holds('other words'),false);
  await board.restore(saved,WORDS,false);assert.equal(klipper.contents,'earlier copy');
  // Another app copied before the restore: its copy stays.
  await board.put(WORDS);klipper.contents='their copy';await board.restore(saved,WORDS,false);
  assert.equal(klipper.contents,'their copy');assert.deepEqual(sets(klipper),[WORDS,'earlier copy',WORDS]);
});

test('KDE: an empty earlier clipboard is cleared again (Klipper ignores an empty set), only while Klipper still holds the words',async()=>{
  const {klipper,board}=klipperDesktop({active:EDITOR});
  klipper.contents='';const empty=await board.save();assert.equal(empty,'');
  await board.put(WORDS);await board.restore(empty,WORDS,false);assert.equal(klipper.contents,'');
  assert.deepEqual(klipper.calls.at(-1),['clearClipboardContents']);
  await board.put(WORDS);klipper.contents='their copy';await board.restore(empty,WORDS,false);
  assert.equal(klipper.contents,'their copy');assert.equal(klipper.calls.filter(([member])=>member==='clearClipboardContents').length,1);
});

test('KDE: after V the words stay on the clipboard for the settle time, so a slow target app still reads them',async()=>{
  const {klipper,board}=klipperDesktop({active:EDITOR});
  const saved=await board.save();await board.put(WORDS);
  const start=performance.now();let restored=false;const restoring=board.restore(saved,WORDS,true).then(()=>{restored=true;});
  await new Promise(resolve=>setTimeout(resolve,1500));
  assert.equal(restored,false);assert.equal(klipper.contents,WORDS,'still the words 1.5 s after V');
  await restoring;assert.ok(performance.now()-start>=2400);assert.equal(klipper.contents,'earlier copy');
});

test('KDE: Klipper missing or silent refuses with a clear message, within the limit',async()=>{
  let {board}=klipperDesktop({active:EDITOR},{missing:true});
  await assert.rejects(board.save(),/^Error: NutType cannot reach the KDE clipboard \(Klipper: The name org\.kde\.klipper was not provided.*\)\. Transcript saved; use Copy\.$/);
  await assert.rejects(board.put(WORDS),/cannot reach the KDE clipboard/);
  ({board}=klipperDesktop({active:EDITOR},{hang:true}));
  let start=performance.now();await assert.rejects(board.save(),/\(Klipper: did not answer\)/);
  assert.ok(performance.now()-start<2600,`${Math.round(performance.now()-start)} ms`);
  start=performance.now();await assert.rejects(board.holds(WORDS,300),/did not answer/);assert.ok(performance.now()-start<800);
});

test('KDE: the words checked on Klipper before Ctrl and before V; gone or Klipper silent inside Ctrl: refused within 500 ms, Ctrl released',async()=>{
  const state={active:EDITOR},W=WORDS;
  const guard=board=>async(target,limit)=>{if(!await board.holds(W,limit))throw new Error('Clipboard changed before paste.');return false;};
  // Gone before Ctrl: no key at all.
  let {desktop,keys,klipper,board}=klipperDesktop(state);
  await board.put(W);klipper.contents='their copy';
  await assert.rejects(desktop.paste({window:EDITOR.id},guard(board)),/Clipboard changed/);assert.deepEqual(keys,[]);
  // Replaced after Ctrl went down: no V, Ctrl released.
  ({desktop,keys,klipper,board}=klipperDesktop(state));
  const live=kde(state,(code,down)=>{if(code===29&&down===1)klipper.contents='their copy';});live.desktop.bus.call=klipper.call;
  await live.desktop.clipboard.put(W);
  await assert.rejects(live.desktop.paste({window:EDITOR.id},guard(live.desktop.clipboard)),/Clipboard changed/);assert.deepEqual(live.keys,[[29,1],[29,0]]);
  // Klipper stops answering while Ctrl is down: the check gets what is left of 500 ms.
  let gets=0;({desktop,keys,klipper,board}=klipperDesktop(state,{gate:member=>member==='getClipboardContents'&&++gets===2?new Promise(()=>{}):undefined}));
  await board.put(W);const start=performance.now();
  await assert.rejects(desktop.paste({window:EDITOR.id},guard(board)),/did not answer/);
  assert.ok(performance.now()-start<900,`${Math.round(performance.now()-start)} ms`);assert.deepEqual(keys,[[29,1],[29,0]]);
  // All in place: the words checked twice, then Ctrl+V.
  ({desktop,keys,klipper,board}=klipperDesktop(state));await board.put(W);
  await desktop.paste({window:EDITOR.id},guard(board));
  assert.deepEqual(keys,[[29,1],[47,1],[47,0],[29,0]]);assert.equal(klipper.calls.filter(([member])=>member==='getClipboardContents').length,2);
});

test('Elsewhere (no KWin: GNOME, other Wayland desktops, X11) the desktop gives no clipboard: Electron\'s stays in use',()=>{
  assert.equal(desktopWith({}).clipboard,undefined);
});

// Council round 10.
test('the portal closes the input session (permission revoked): the grant is forgotten, a newer grant is kept',async t=>{
  const p=portal(t);await p.desktop.enableInput();assert.equal(p.desktop.remoteSession,'/session/1');
  p.desktop.signals.emit('/session/1 Closed',{});
  assert.equal(p.desktop.remoteSession,undefined);assert.throws(()=>p.desktop.inputReady(),/Enable desktop input permission/);
  await p.desktop.enableInput();await p.desktop.enableInput();assert.equal(p.desktop.remoteSession,'/session/3');
  p.desktop.signals.emit('/session/2 Closed',{});assert.equal(p.desktop.remoteSession,'/session/3');
});

test('KDE: a key call that never answers fails within its limit; V and Ctrl are released',async()=>{
  for(const stuck of [[29,1],[47,1]]){
    const {desktop,keys}=kde({active:EDITOR}),calls=[];
    desktop.remote={NotifyKeyboardKeycode:(_s,_o,code,down)=>{calls.push([code,down]);return code===stuck[0]&&down===stuck[1]?new Promise(()=>{}):Promise.resolve();}};
    let sent=false;const start=performance.now();
    await assert.rejects(desktop.paste({window:EDITOR.id},()=>false,undefined,()=>{sent=true;}),/^Error: Desktop input: did not answer\. Transcript saved\.$/);
    assert.ok(performance.now()-start<4500,`${Math.round(performance.now()-start)} ms`);
    assert.equal(sent,stuck[0]===47,'a V-down that timed out may still arrive: the restore waits');
    assert.deepEqual(calls,stuck[0]===29?[[29,1],[29,0]]:[[29,1],[47,1],[47,0],[29,0]]);
  }
});
