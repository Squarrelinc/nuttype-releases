import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import dbus from 'dbus-next';
import { dockScript, queryScript, kwinDock, BAR_TITLE, barMoving, REPORT } from '../src/platform/kwin.mjs';
import { fakeWindow, fakeKwin, queryBus, barReport, KWIN } from './kwin-fakes.mjs';


const BOTTOM={edge:'bottom',at:0.5},script=(pid,anchor=BOTTOM)=>dockScript(pid,anchor,':1.50','n0nce');

test('bar script places only its own bar: bottom center at rest, in place through resizes and screen changes',()=>{
  const bar=fakeWindow(4242,BAR_TITLE,56,12),hub=fakeWindow(4242,'NutType',1180,820),other=fakeWindow(77,BAR_TITLE,56,12);
  const area={value:{x:340,y:1080,width:1920,height:1040}},kwin=fakeKwin([bar,hub,other],area);
  vm.runInNewContext(script(4242),kwin);
  assert.deepEqual({...bar.frameGeometry},{x:1272,y:2108,width:56,height:12});
  assert.deepEqual([bar.keepAbove,bar.skipTaskbar,bar.skipPager,bar.skipSwitcher],[true,true,true,true]);
  for(const w of [hub,other])assert.deepEqual([w.frameGeometry.x,w.keepAbove,w.skipTaskbar],[10,false,false]);
  bar.resize(240,92);assert.deepEqual({...bar.frameGeometry},{x:1180,y:2028,width:240,height:92});
  bar.resize(56,12);assert.deepEqual({...bar.frameGeometry},{x:1272,y:2108,width:56,height:12});
  area.value={x:0,y:0,width:2560,height:1040};kwin.workspace.screensChanged.emit();
  assert.deepEqual({...bar.frameGeometry},{x:1252,y:1028,width:56,height:12});
  // Shown again later (hide unmaps it): a new window is adopted as it appears.
  const again=fakeWindow(4242,BAR_TITLE,56,12);kwin.workspace.windowAdded.emit(again);
  assert.deepEqual([again.frameGeometry.x,again.keepAbove],[1252,true]);
  // It reported once, at start: NutType then knows that the script runs.
  assert.deepEqual(kwin.reports,[[':1.50',REPORT.path,REPORT.iface,REPORT.bar,'n0nce','bottom','0.5']]);
});

test('bar script: a drag follows the cursor, snaps to the nearest edge of that screen, reports it and stays there',()=>{
  const bar=fakeWindow(7,BAR_TITLE,240,92),editor=fakeWindow(2,'Editor',800,600);
  const area={value:{x:0,y:0,width:1920,height:1000},second:{x:1920,y:0,width:2560,height:1400}},kwin=fakeKwin([bar,editor],area),{workspace}=kwin;
  const cursor=(x,y)=>{workspace.cursorPos={x,y};workspace.cursorPosChanged.emit();};
  vm.runInNewContext(script(7),kwin);assert.deepEqual([bar.frameGeometry.x,bar.frameGeometry.y],[840,908]);
  cursor(960,980);assert.equal(bar.frameGeometry.x,840);
  bar.title(barMoving(120,72));cursor(1000,900);assert.deepEqual([bar.frameGeometry.x,bar.frameGeometry.y],[880,828]);
  // Nothing pulls it back mid-drag: not an activation, not a screen change.
  workspace.windowActivated.emit(editor);workspace.screensChanged.emit();assert.equal(bar.frameGeometry.x,880);
  cursor(4400,700);bar.title(BAR_TITLE);
  assert.deepEqual(kwin.reports.at(-1).slice(3),[REPORT.bar,'n0nce','right',String(bar.frameGeometry.y/1400+46/1400)]);
  assert.equal(bar.frameGeometry.x,4240);
  cursor(4300,100);assert.equal(bar.frameGeometry.x,4240);
  // The pill keeps the same center, and follows the cursor to another screen at once.
  const center=bar.frameGeometry.y+46;bar.resize(12,56);assert.deepEqual([bar.frameGeometry.x,bar.frameGeometry.y+28],[4468,center]);
  cursor(100,100);assert.equal(bar.frameGeometry.x,1908);
  // A flick: the cursor is already there when the title arrives, and moves no more.
  workspace.cursorPos={x:20,y:500};bar.title(barMoving(6,28));bar.title(BAR_TITLE);assert.deepEqual(kwin.reports.at(-1).slice(5),['left','0.5']);assert.equal(bar.frameGeometry.x,0);
  // A bar closed mid-drag lets the cursor go.
  bar.title(barMoving(6,28));workspace.windowRemoved.emit(bar);const still=bar.frameGeometry.x;cursor(900,500);assert.equal(bar.frameGeometry.x,still);
});

test('bar script hands focus back to the window the user was in',()=>{
  const bar=fakeWindow(1,BAR_TITLE,56,12),editor=fakeWindow(2,'Editor',800,600),browser=fakeWindow(3,'Browser',800,600);
  const kwin=fakeKwin([bar,editor,browser],{value:{x:0,y:0,width:1000,height:1000}});
  kwin.workspace.activeWindow=editor;vm.runInNewContext(script(1),kwin);
  const activate=w=>{kwin.workspace.activeWindow=w;kwin.workspace.windowActivated.emit(w);};
  activate(bar);assert.equal(kwin.workspace.activeWindow,editor);
  activate(browser);activate(null);activate(bar);assert.equal(kwin.workspace.activeWindow,browser);
  browser.deleted=true;activate(bar);assert.equal(kwin.workspace.activeWindow,bar);
});

test('query script names the active window, as strings, and counts NutType\'s own bar as none, dragged or not',()=>{
  const dragged=fakeWindow(1,barMoving(3,4),56,12),bar=fakeWindow(1,BAR_TITLE,56,12),editor=fakeWindow(2,'Editor',800,600),hub=fakeWindow(1,'NutType',800,600),xterm=fakeWindow(3,'Terminal',800,600,{x11:true});
  const ask=active=>{const kwin=fakeKwin([dragged,bar,editor,hub],{value:{x:0,y:0,width:1000,height:1000}});kwin.workspace.activeWindow=active;vm.runInNewContext(queryScript(1,':1.9','n0nce'),kwin);return kwin.reports;};
  const head=[':1.9',REPORT.path,REPORT.iface,REPORT.member,'n0nce'];
  assert.deepEqual(ask(editor),[[...head,String(editor.internalId),'2','class-2','Editor','wayland']]);
  assert.deepEqual(ask(hub),[[...head,String(hub.internalId),'1','class-1','NutType','wayland']]);
  // An XWayland window: KWin names its class X11Window.
  assert.deepEqual(ask(xterm),[[...head,String(xterm.internalId),'3','class-3','Terminal','x11']]);
  for(const w of [dragged,bar,null])assert.deepEqual(ask(w),[[...head,'','','','','']]);
  // A title that changed since the last activation: the query reads it now.
  editor.caption='Password manager';assert.equal(ask(editor)[0][8],'Password manager');
});

test('query script text carries bus name and nonce as data, not code',()=>{
  const text=queryScript(1,'a"; evil(); "','b"; evil(); "');
  assert.match(text,/"a\\"; evil\(\); \\"","\/com/);assert.match(text,/"b\\"; evil\(\); \\""/);
});


// Fake session bus for script loads: answer(message) gives each call's reply. A started script reports, unless mute.
function busOf(answer,{mute=()=>false}={}){
  let text;
  const bus={name:':1.50',handlers:[],sent:[],addMethodHandler:fn=>bus.handlers.push(fn),send:message=>bus.sent.push(message),
    call:async message=>{
      if(message.member==='GetNameOwner')return {body:[KWIN]};
      if(message.member==='loadScript')text=fs.readFileSync(message.body[0],'utf8');
      const reply=await answer(message);if(message.member==='start'&&!mute())setTimeout(()=>bus.handlers.forEach(fn=>fn(barReport(text))),1);return reply;
    }};
  return bus;
}

test('kwinDock loads, runs and unloads its own named script in order, and removes the file',async t=>{
  const file=scratch(t),calls=[];
  const bus=busOf(async message=>{calls.push([message.path,message.member,...message.body]);if(message.member!=='unloadScript')assert.ok(fs.existsSync(file));return {body:message.member==='loadScript'?[7]:[true]};});
  const kwin=kwinDock({file,pid:99,bus});
  await Promise.all([kwin.set(true),kwin.set(true)]);
  assert.equal(kwin.loaded,true);assert.match(fs.readFileSync(file,'utf8'),/const PID=99,/);
  assert.deepEqual(calls,[['/Scripting','unloadScript','nuttype-dock-99'],['/Scripting','loadScript',file,'nuttype-dock-99'],['/Scripting','start']]);
  calls.length=0;await kwin.set(false);
  assert.deepEqual(calls,[['/Scripting','unloadScript','nuttype-dock-99']]);assert.equal(kwin.loaded,false);assert.equal(fs.existsSync(file),false);
});

const scratch=t=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nuttype-kwin-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return path.join(dir,'kwin-dock.js');};
// Fake KWin: fail(member) decides each answer: undefined answers, an Error rejects, 'stall' never answers.
const fakeBus=(calls,fail=()=>{})=>busOf(message=>{calls.push(message.member);const f=fail(message.member);
  if(f==='stall')return new Promise(()=>{});if(f instanceof Error)return Promise.reject(f);return Promise.resolve({body:message.member==='loadScript'?[f??3]:[true]});});

test('kwinDock: a refused, failed or stalled load leaves nothing behind, and the next set(true) retries',async t=>{
  const file=scratch(t);
  for(const [failing,answer,message] of [['loadScript',-1,/did not load/],['start',new Error('no run'),/no run/],['loadScript',new Error('no load'),/no load/],['start','stall',/did not answer/]]){
    const calls=[];let broken=true;
    const kwin=kwinDock({file,pid:5,callLimit:30,bus:fakeBus(calls,member=>broken&&member===failing?answer:undefined)});
    await assert.rejects(kwin.set(true),message);
    assert.equal(kwin.loaded,false);assert.equal(fs.existsSync(file),false);assert.equal(calls.at(-1),'unloadScript');
    broken=false;calls.length=0;await kwin.set(true);
    assert.equal(kwin.loaded,true);assert.deepEqual(calls,['unloadScript','loadScript','start']);
  }
});

test('kwinDock: a script that KWin loads but never runs is a failed load, not a silent one',async t=>{
  const file=scratch(t),calls=[];let muted=true;
  const kwin=kwinDock({file,pid:5,callLimit:30,bus:busOf(async message=>{calls.push(message.member);return {body:message.member==='loadScript'?[2]:[true]};},{mute:()=>muted})});
  await assert.rejects(kwin.set(true),/did not answer/);assert.equal(kwin.loaded,false);assert.equal(calls.at(-1),'unloadScript');
  muted=false;await kwin.set(true);assert.equal(kwin.loaded,true);
});

test('kwinDock: a dropped bar reaches onMoved only from KWin, with the script\'s nonce and a sane anchor',async t=>{
  const file=scratch(t),moves=[],bus=busOf(async message=>({body:message.member==='loadScript'?[3]:[true]}));
  const kwin=kwinDock({file,pid:5,bus,anchor:()=>({edge:'left',at:0.25}),onMoved:anchor=>moves.push(anchor)});
  await kwin.set(true);const text=fs.readFileSync(file,'utf8');assert.match(text,/let anchor=\{"edge":"left","at":0.25\}/);assert.deepEqual(moves,[]);
  const drop=(...args)=>bus.handlers[0](barReport(text,...args));
  drop('right','0.4');assert.deepEqual(moves,[{edge:'right',at:0.4}]);
  drop('right','0.9',{sender:':1.66'});drop('right','0.9',{nonce:'0'.repeat(32)});drop('top','0.9');drop('left','2');drop('left','NaN');
  assert.equal(moves.length,1);await kwin.set(false);drop('left','0.1');assert.equal(moves.length,1);
});

test('kwinDock: a session bus that throws at once rejects cleanly and leaves no file',async t=>{
  const file=scratch(t),kwin=kwinDock({file,pid:8,callLimit:20,bus:{addMethodHandler(){},call(){throw new Error('no session bus');}}});
  await assert.rejects(kwin.set(true),/no session bus/);assert.equal(kwin.loaded,false);assert.equal(fs.existsSync(file),false);
  await new Promise(resolve=>setTimeout(resolve,40)); // no stray timeout rejection may follow (node:test fails on one)
});

// Only a query that must fail gets a short limit: each one writes its script to disk first, which a busy machine can delay.
test('kwinDock query: the active window now, from KWin only, with its own nonce; checked; nothing left behind',async t=>{
  const file=scratch(t),dir=path.dirname(file);let active=fakeWindow(2,'notes.txt',800,600),sender=KWIN;
  const bus=queryBus({active:()=>active,sender:()=>sender}),kwin=kwinDock({file,pid:9,bus});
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
  await assert.rejects(kwin.query({limit:1000}),/KWin did not answer/);assert.equal(bus.sent.at(-1).errorName,'org.freedesktop.DBus.Error.AccessDenied');
});

test('kwinDock query: KWin replaced (new owner) or a bad answer never yields a target',async t=>{
  // The answer comes from the old KWin connection after org.kde.KWin moved: refused.
  let owner=KWIN;const active=fakeWindow(2,'notes.txt',800,600);
  const moved=queryBus({active:()=>active,owner:()=>owner}),kwin=kwinDock({file:scratch(t),pid:9,bus:moved});
  owner=':1.99';await assert.rejects(kwin.query({limit:1000}),/KWin did not answer/);
  // A stray answer with no matching nonce: refused, handled.
  const stray=new dbus.Message({type:dbus.MessageType.METHOD_CALL,serial:1,sender:KWIN,path:REPORT.path,interface:REPORT.iface,member:REPORT.member,signature:'ssssss',body:['nope','','','','','']});
  assert.equal(moved.handlers[0](stray),true);assert.equal(moved.sent.at(-1).errorName,'org.freedesktop.DBus.Error.AccessDenied');
  assert.equal(moved.handlers[0]({...stray,path:'/elsewhere'}),false);
  // From KWin but malformed: none.
  const id=String(active.internalId);
  for(const bad of [a=>[a[0],'not-a-uuid',...a.slice(2)],a=>[a[0],id,'12x',...a.slice(3)],a=>[...a.slice(0,3),'a'.repeat(257),...a.slice(4)],a=>[...a.slice(0,4),'b'.repeat(4097),a[5]],a=>[a[0],'',...a.slice(2)],
    a=>[...a.slice(0,5),'X11'],a=>[...a.slice(0,5),''],a=>a.slice(0,5)]){
    const k=kwinDock({file:scratch(t),pid:9,bus:queryBus({active:()=>active,body:bad})});
    assert.deepEqual(await k.query(),{id:'',pid:0,app:'',title:'',x11:false});
  }
});


test('kwinDock holdQuit: once, unloads after a pending load, and quits by the deadline when KWin stalls',async t=>{
  const file=scratch(t),event=()=>({prevented:false,preventDefault(){this.prevented=true;}});
  // Pending load: quit waits for it, then unloads.
  let calls=[],quits=0,release;const gate=new Promise(resolve=>{release=resolve;});
  const slow=busOf(async message=>{calls.push(message.member);if(message.member==='start')await gate;return {body:message.member==='loadScript'?[3]:[true]};});
  let kwin=kwinDock({file,pid:6,bus:slow});const loading=kwin.set(true);
  const first=event();assert.equal(kwin.holdQuit(first,{quit:()=>quits++}),true);assert.equal(first.prevented,true);
  const again=event();assert.equal(kwin.holdQuit(again,{quit:()=>quits++}),true);assert.equal(again.prevented,true,'a second quit waits for the first');
  await new Promise(resolve=>setTimeout(resolve,10));assert.equal(quits,0);release();await loading;await new Promise(resolve=>setTimeout(resolve,10));
  assert.deepEqual(calls,['unloadScript','loadScript','start','unloadScript']);assert.equal(quits,1);assert.equal(fs.existsSync(file),false);
  const second=event();assert.equal(kwin.holdQuit(second,{quit:()=>quits++}),false);assert.equal(second.prevented,false);
  // Stalled KWin: quit still goes ahead at the deadline, once.
  calls=[];quits=0;kwin=kwinDock({file,pid:7,callLimit:10_000,bus:fakeBus(calls,member=>member==='unloadScript'&&calls.length>3?'stall':undefined)});
  await kwin.set(true);assert.equal(kwin.holdQuit(event(),{quit:()=>quits++},20),true);
  await new Promise(resolve=>setTimeout(resolve,60));assert.equal(quits,1);assert.equal(kwin.holdQuit(event(),{quit:()=>quits++},20),false);
});

test('bar page title is the one the bar script matches',()=>{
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
