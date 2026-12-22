import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import dbus from 'dbus-next';
import { dockScript, queryScript, kwinDock, DOCK_TITLE, BAR_TITLE, REPORT } from '../src/platform/kwin.mjs';
import { fakeWindow, fakeKwin, queryBus, KWIN } from './kwin-fakes.mjs';


test('dock script docks only its own titled window, flush right and centered, through resizes and screen changes',()=>{
  const dock=fakeWindow(4242,DOCK_TITLE,6,48),hub=fakeWindow(4242,'NutType',1180,820),other=fakeWindow(77,DOCK_TITLE,6,48);
  const area={value:{x:340,y:1080,width:1920,height:1040}},kwin=fakeKwin([dock,hub,other],area);
  vm.runInNewContext(dockScript(4242),kwin);
  assert.deepEqual(dock.frameGeometry,{x:2254,y:1576,width:6,height:48});
  assert.deepEqual([dock.keepAbove,dock.skipTaskbar,dock.skipPager,dock.skipSwitcher],[true,true,true,true]);
  for(const w of [hub,other])assert.deepEqual([w.frameGeometry.x,w.keepAbove,w.skipTaskbar],[10,false,false]);
  dock.resize(240,140);assert.deepEqual(dock.frameGeometry,{x:2020,y:1530,width:240,height:140});
  dock.resize(6,48);assert.deepEqual(dock.frameGeometry,{x:2254,y:1576,width:6,height:48});
  area.value={x:0,y:0,width:2560,height:1040};kwin.workspace.screensChanged.emit();
  assert.deepEqual(dock.frameGeometry,{x:2554,y:496,width:6,height:48});
  // Shown again later (hide unmaps it): a new window is adopted as it appears.
  const again=fakeWindow(4242,DOCK_TITLE,6,48);kwin.workspace.windowAdded.emit(again);
  assert.deepEqual([again.frameGeometry.x,again.keepAbove],[2554,true]);
  kwin.workspace.windowAdded.emit(fakeWindow(4242,'Some other title',6,48));
});

test('dock script hands focus back to the window the user was in',()=>{
  const dock=fakeWindow(1,DOCK_TITLE,6,48),editor=fakeWindow(2,'Editor',800,600),browser=fakeWindow(3,'Browser',800,600);
  const kwin=fakeKwin([dock,editor,browser],{value:{x:0,y:0,width:1000,height:1000}});
  kwin.workspace.activeWindow=editor;vm.runInNewContext(dockScript(1),kwin);
  const activate=w=>{kwin.workspace.activeWindow=w;kwin.workspace.windowActivated.emit(w);};
  activate(dock);assert.equal(kwin.workspace.activeWindow,editor);
  activate(browser);activate(null);activate(dock);assert.equal(kwin.workspace.activeWindow,browser);
  browser.deleted=true;activate(dock);assert.equal(kwin.workspace.activeWindow,dock);
});

test('dock script adopts the controls bar too: kept above, bottom-center of the active screen, focus handed back',()=>{
  const bar=fakeWindow(7,BAR_TITLE,680,112),editor=fakeWindow(2,'Editor',800,600),stranger=fakeWindow(8,BAR_TITLE,680,112);
  const area={value:{x:0,y:0,width:1920,height:1040},second:{x:1920,y:0,width:2560,height:1400}},kwin=fakeKwin([bar,editor,stranger],area);
  kwin.workspace.activeWindow=editor;vm.runInNewContext(dockScript(7),kwin);
  assert.deepEqual(bar.frameGeometry,{x:620,y:880,width:680,height:112});
  assert.deepEqual([bar.keepAbove,bar.skipTaskbar,bar.skipPager,bar.skipSwitcher],[true,true,true,true]);
  assert.deepEqual([stranger.frameGeometry.x,stranger.keepAbove],[10,false]);
  // Work moves to the second screen: the bar follows on the next activation, resize or screen change.
  kwin.workspace.activeScreen='second';kwin.workspace.windowActivated.emit(editor);
  assert.deepEqual(bar.frameGeometry,{x:2860,y:1240,width:680,height:112});
  bar.resize(600,112);assert.deepEqual(bar.frameGeometry,{x:2900,y:1240,width:600,height:112});
  area.second={x:1920,y:0,width:2560,height:1000};kwin.workspace.virtualScreenGeometryChanged.emit();
  assert.deepEqual(bar.frameGeometry,{x:2900,y:840,width:600,height:112});
  // Hidden and shown again: the new window is placed at once.
  const again=fakeWindow(7,BAR_TITLE,680,112);kwin.workspace.windowAdded.emit(again);
  assert.deepEqual([again.frameGeometry.x,again.frameGeometry.y,again.keepAbove],[2860,840,true]);
  // KWin activates the bar (shown, clicked): focus goes back to the editor.
  kwin.workspace.activeWindow=bar;kwin.workspace.windowActivated.emit(bar);assert.equal(kwin.workspace.activeWindow,editor);
});

test('query script names the active window, as strings, and counts NutType\'s own dock and bar as none',()=>{
  const dock=fakeWindow(1,DOCK_TITLE,6,48),bar=fakeWindow(1,BAR_TITLE,680,112),editor=fakeWindow(2,'Editor',800,600),hub=fakeWindow(1,'NutType',800,600),xterm=fakeWindow(3,'Terminal',800,600,{x11:true});
  const ask=active=>{const kwin=fakeKwin([dock,bar,editor,hub],{value:{x:0,y:0,width:1000,height:1000}});kwin.workspace.activeWindow=active;vm.runInNewContext(queryScript(1,':1.9','n0nce'),kwin);return kwin.reports;};
  const head=[':1.9',REPORT.path,REPORT.iface,REPORT.member,'n0nce'];
  assert.deepEqual(ask(editor),[[...head,String(editor.internalId),'2','class-2','Editor','wayland']]);
  assert.deepEqual(ask(hub),[[...head,String(hub.internalId),'1','class-1','NutType','wayland']]);
  // An XWayland window: KWin names its class X11Window.
  assert.deepEqual(ask(xterm),[[...head,String(xterm.internalId),'3','class-3','Terminal','x11']]);
  for(const w of [dock,bar,null])assert.deepEqual(ask(w),[[...head,'','','','','']]);
  // A title that changed since the last activation: the query reads it now.
  editor.caption='Password manager';assert.equal(ask(editor)[0][8],'Password manager');
});

test('query script text carries bus name and nonce as data, not code',()=>{
  const text=queryScript(1,'a"; evil(); "','b"; evil(); "');
  assert.match(text,/"a\\"; evil\(\); \\"","\/com/);assert.match(text,/"b\\"; evil\(\); \\""/);
});


// Fake session bus for script loads: answer(message) gives each call's reply.
function busOf(answer){
  const bus={name:':1.50',handlers:[],sent:[],addMethodHandler:fn=>bus.handlers.push(fn),send:message=>bus.sent.push(message),
    call:message=>message.member==='GetNameOwner'?Promise.resolve({body:[KWIN]}):answer(message)};
  return bus;
}

test('kwinDock loads, runs and unloads its own named script in order, and removes the file',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nuttype-kwin-')),file=path.join(dir,'kwin-dock.js'),calls=[];
  const bus=busOf(async message=>{calls.push([message.path,message.member,...message.body]);if(message.member!=='unloadScript')assert.ok(fs.existsSync(file));return {body:message.member==='loadScript'?[7]:[true]};});
  const kwin=kwinDock({file,pid:99,bus});
  await Promise.all([kwin.set(true),kwin.set(true)]);
  assert.equal(kwin.loaded,true);assert.match(fs.readFileSync(file,'utf8'),/const PID=99,/);
  assert.deepEqual(calls,[['/Scripting','unloadScript','nuttype-dock-99'],['/Scripting','loadScript',file,'nuttype-dock-99'],['/Scripting/Script7','run']]);
  calls.length=0;await kwin.set(false);
  assert.deepEqual(calls,[['/Scripting','unloadScript','nuttype-dock-99']]);assert.equal(kwin.loaded,false);assert.equal(fs.existsSync(file),false);
  fs.rmSync(dir,{recursive:true,force:true});
});

const scratch=t=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nuttype-kwin-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return path.join(dir,'kwin-dock.js');};
// Fake KWin: fail(member) decides each answer: undefined answers, an Error rejects, 'stall' never answers.
const fakeBus=(calls,fail=()=>{})=>busOf(message=>{calls.push(message.member);const f=fail(message.member);
  if(f==='stall')return new Promise(()=>{});if(f instanceof Error)return Promise.reject(f);return Promise.resolve({body:message.member==='loadScript'?[f??3]:[true]});});

test('kwinDock: a refused, failed or stalled load leaves nothing behind, and the next set(true) retries',async t=>{
  const file=scratch(t);
  for(const [failing,answer,message] of [['loadScript',-1,/did not load/],['run',new Error('no run'),/no run/],['loadScript',new Error('no load'),/no load/],['run','stall',/did not answer/]]){
    const calls=[];let broken=true;
    const kwin=kwinDock({file,pid:5,callLimit:30,bus:fakeBus(calls,member=>broken&&member===failing?answer:undefined)});
    await assert.rejects(kwin.set(true),message);
    assert.equal(kwin.loaded,false);assert.equal(fs.existsSync(file),false);assert.equal(calls.at(-1),'unloadScript');
    broken=false;calls.length=0;await kwin.set(true);
    assert.equal(kwin.loaded,true);assert.deepEqual(calls,['unloadScript','loadScript','run']);
  }
});

test('kwinDock: a session bus that throws at once rejects cleanly and leaves no file',async t=>{
  const file=scratch(t),kwin=kwinDock({file,pid:8,callLimit:20,bus:{addMethodHandler(){},call(){throw new Error('no session bus');}}});
  await assert.rejects(kwin.set(true),/no session bus/);assert.equal(kwin.loaded,false);assert.equal(fs.existsSync(file),false);
  await new Promise(resolve=>setTimeout(resolve,40)); // no stray timeout rejection may follow (node:test fails on one)
});

test('kwinDock query: the active window now, from KWin only, with its own nonce; checked; nothing left behind',async t=>{
  const file=scratch(t),dir=path.dirname(file);let active=fakeWindow(2,'notes.txt',800,600),sender=KWIN;
  const bus=queryBus({active:()=>active,sender:()=>sender}),kwin=kwinDock({file,pid:9,bus,callLimit:100});
  assert.deepEqual(await kwin.query(),{id:String(active.internalId),pid:2,app:'class-2',title:'notes.txt',x11:false});
  assert.equal(bus.sent.at(-1).type,dbus.MessageType.METHOD_RETURN);
  // Fresh each time: a new window or a new title shows at once.
  active.caption='Password manager';assert.equal((await kwin.query()).title,'Password manager');
  active=null;assert.deepEqual(await kwin.query(),{id:'',pid:0,app:'',title:'',x11:false});
  // Each query script is unloaded and its file removed, in the background (poll: a slow runner takes longer than 10 ms).
  for(let i=0;i<200&&(fs.readdirSync(dir).length||bus.calls.filter(c=>c[0]==='unloadScript').length<3);i++)await new Promise(resolve=>setTimeout(resolve,5));
  const loads=bus.calls.filter(c=>c[0]==='loadScript'),unloads=bus.calls.filter(c=>c[0]==='unloadScript').map(c=>c[1]);
  assert.equal(loads.length,3);for(const [,,script] of loads){assert.match(script,/^nuttype-query-9-[0-9a-f]{12}$/);assert.equal(unloads.filter(u=>u===script).length,1);}
  assert.deepEqual(fs.readdirSync(dir),[]);
  // Another session process answering: refused, and the query fails (callers refuse to paste) rather than trusting it.
  active=fakeWindow(3,'chat',800,600);sender=':1.66';
  await assert.rejects(kwin.query(),/KWin did not answer/);assert.equal(bus.sent.at(-1).errorName,'org.freedesktop.DBus.Error.AccessDenied');
});

test('kwinDock query: KWin replaced (new owner) or a bad answer never yields a target',async t=>{
  // The answer comes from the old KWin connection after org.kde.KWin moved: refused.
  let owner=KWIN;const active=fakeWindow(2,'notes.txt',800,600);
  const moved=queryBus({active:()=>active,owner:()=>owner}),kwin=kwinDock({file:scratch(t),pid:9,bus:moved,callLimit:100});
  owner=':1.99';await assert.rejects(kwin.query(),/KWin did not answer/);
  // A stray answer with no matching nonce: refused, handled.
  const stray=new dbus.Message({type:dbus.MessageType.METHOD_CALL,serial:1,sender:KWIN,path:REPORT.path,interface:REPORT.iface,member:REPORT.member,signature:'ssssss',body:['nope','','','','','']});
  assert.equal(moved.handlers[0](stray),true);assert.equal(moved.sent.at(-1).errorName,'org.freedesktop.DBus.Error.AccessDenied');
  assert.equal(moved.handlers[0]({...stray,path:'/elsewhere'}),false);
  // From KWin but malformed: none.
  const id=String(active.internalId);
  for(const bad of [a=>[a[0],'not-a-uuid',...a.slice(2)],a=>[a[0],id,'12x',...a.slice(3)],a=>[...a.slice(0,3),'a'.repeat(257),...a.slice(4)],a=>[...a.slice(0,4),'b'.repeat(4097),a[5]],a=>[a[0],'',...a.slice(2)],
    a=>[...a.slice(0,5),'X11'],a=>[...a.slice(0,5),''],a=>a.slice(0,5)]){
    const k=kwinDock({file:scratch(t),pid:9,bus:queryBus({active:()=>active,body:bad}),callLimit:100});
    assert.deepEqual(await k.query(),{id:'',pid:0,app:'',title:'',x11:false});
  }
});


test('kwinDock holdQuit: once, unloads after a pending load, and quits by the deadline when KWin stalls',async t=>{
  const file=scratch(t),event=()=>({prevented:false,preventDefault(){this.prevented=true;}});
  // Pending load: quit waits for it, then unloads.
  let calls=[],quits=0,release;const gate=new Promise(resolve=>{release=resolve;});
  const slow=busOf(async message=>{calls.push(message.member);if(message.member==='run')await gate;return {body:message.member==='loadScript'?[3]:[true]};});
  let kwin=kwinDock({file,pid:6,bus:slow});const loading=kwin.set(true);
  const first=event();assert.equal(kwin.holdQuit(first,{quit:()=>quits++}),true);assert.equal(first.prevented,true);
  await new Promise(resolve=>setTimeout(resolve,10));release();await loading;await new Promise(resolve=>setTimeout(resolve,10));
  assert.deepEqual(calls,['unloadScript','loadScript','run','unloadScript']);assert.equal(quits,1);assert.equal(fs.existsSync(file),false);
  const second=event();assert.equal(kwin.holdQuit(second,{quit:()=>quits++}),false);assert.equal(second.prevented,false);
  // Stalled KWin: quit still goes ahead at the deadline, once.
  calls=[];quits=0;kwin=kwinDock({file,pid:7,callLimit:10_000,bus:fakeBus(calls,member=>member==='unloadScript'&&calls.length>3?'stall':undefined)});
  await kwin.set(true);assert.equal(kwin.holdQuit(event(),{quit:()=>quits++},20),true);
  await new Promise(resolve=>setTimeout(resolve,60));assert.equal(quits,1);assert.equal(kwin.holdQuit(event(),{quit:()=>quits++},20),false);
});

test('floating page title is the one the dock script matches',()=>{
  assert.match(fs.readFileSync(new URL('../src/renderer/floating.html',import.meta.url),'utf8'),new RegExp(`<title>${DOCK_TITLE}</title>`));
});

test('controls bar page title is the one the dock script matches',()=>{
  assert.match(fs.readFileSync(new URL('../src/renderer/overlay.html',import.meta.url),'utf8'),new RegExp(`<title>${BAR_TITLE}</title>`));
});

test('kwinDock query: the answer returns at once, never after a slow unload; cleanup still finishes',async t=>{
  const file=scratch(t);let finish;const unloading=new Promise(resolve=>{finish=resolve;});
  const bus=queryBus({active:()=>fakeWindow(2,'notes.txt',800,600),unload:()=>unloading}),kwin=kwinDock({file,pid:9,bus,callLimit:5000});
  const start=performance.now(),answer=await kwin.query();
  assert.equal(answer.title,'notes.txt');assert.ok(performance.now()-start<1000,`answered after ${performance.now()-start} ms`);
  // Removal runs in the background: poll (a loaded test machine can take more than a few ms).
  for(let i=0;i<200&&fs.readdirSync(path.dirname(file)).length;i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(fs.readdirSync(path.dirname(file)).length,0,'query file removed once the script ran');
  assert.equal(bus.calls.filter(c=>c[0]==='unloadScript').length,1,'unload started in the background');finish();
});

test('kwinDock query: a stalled KWin fails within the limit given',async t=>{
  const bus=queryBus({active:()=>null,run:()=>'stall'}),kwin=kwinDock({file:scratch(t),pid:9,bus,callLimit:5000});
  const start=performance.now();await assert.rejects(kwin.query({limit:50}),/KWin did not answer/);
  assert.ok(performance.now()-start<500);
});

test('kwinDock query: a failed file removal still unloads the script, and nothing rejects unhandled',async t=>{
  const unhandled=[],seen=error=>unhandled.push(error);process.on('unhandledRejection',seen);t.after(()=>process.off('unhandledRejection',seen));
  const denied=()=>Object.assign(new Error('EACCES: permission denied'),{code:'EACCES'});
  const saved=[fs.promises.rm,fs.rmSync];t.after(()=>{[fs.promises.rm,fs.rmSync]=saved;});
  fs.promises.rm=async(p,...rest)=>{if(String(p).includes('-query-'))throw denied();return saved[0](p,...rest);};
  fs.rmSync=(p,...rest)=>{if(String(p).includes('-query-'))throw denied();return saved[1](p,...rest);};
  const bus=queryBus({active:()=>fakeWindow(2,'notes.txt',800,600)}),kwin=kwinDock({file:scratch(t),pid:9,bus});
  assert.equal((await kwin.query()).title,'notes.txt');
  await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(bus.calls.filter(c=>c[0]==='unloadScript').length,1);assert.deepEqual(unhandled,[]);
});
