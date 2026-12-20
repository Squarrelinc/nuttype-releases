import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { dockScript, kwinDock, DOCK_TITLE } from '../src/platform/kwin.mjs';

const signal=()=>{const fns=[];return {connect:fn=>fns.push(fn),emit:(...args)=>fns.forEach(fn=>fn(...args))};};
// A fake KWin window: setting frameGeometry fires frameGeometryChanged, as KWin does.
function fakeWindow(pid,caption,width,height){
  const w={pid,caption,keepAbove:false,skipTaskbar:false,skipPager:false,skipSwitcher:false,frameGeometryChanged:signal(),_g:{x:10,y:10,width,height}};
  Object.defineProperty(w,'frameGeometry',{get:()=>({...w._g}),set:g=>{w._g={...g};w.frameGeometryChanged.emit();}});
  w.resize=(width,height)=>{w._g={...w._g,width,height};w.frameGeometryChanged.emit();};
  return w;
}
function fakeKwin(windows,area){
  const workspace={windowList:()=>windows,windowAdded:signal(),windowActivated:signal(),activeWindow:null,screensChanged:signal(),virtualScreenGeometryChanged:signal(),screens:['first','second'],currentDesktop:'desk',
    clientArea:(option,screen,desktop)=>{assert.deepEqual([option,screen,desktop],['max','first','desk']);return {...area.value};}};
  return {workspace,KWin:{MaximizeArea:'max'}};
}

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

test('dock script text carries pid and title as data, not code',()=>{
  const text=dockScript(1,'a"; evil(); "');
  assert.match(text,/TITLE="a\\"; evil\(\); \\""/);
});

test('kwinDock loads, runs and unloads its own named script in order, and removes the file',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nuttype-kwin-')),file=path.join(dir,'kwin-dock.js'),calls=[];
  const bus={call:async message=>{calls.push([message.path,message.member,...message.body]);assert.ok(fs.existsSync(file));return {body:message.member==='loadScript'?[7]:[true]};}};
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
const fakeBus=(calls,fail=()=>{})=>({call:message=>{calls.push(message.member);const f=fail(message.member);
  if(f==='stall')return new Promise(()=>{});if(f instanceof Error)return Promise.reject(f);return Promise.resolve({body:message.member==='loadScript'?[f??3]:[true]});}});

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
  const file=scratch(t),kwin=kwinDock({file,pid:8,callLimit:20,bus:{call(){throw new Error('no session bus');}}});
  await assert.rejects(kwin.set(true),/no session bus/);assert.equal(kwin.loaded,false);assert.equal(fs.existsSync(file),false);
  await new Promise(resolve=>setTimeout(resolve,40)); // no stray timeout rejection may follow (node:test fails on one)
});

test('kwinDock holdQuit: once, unloads after a pending load, and quits by the deadline when KWin stalls',async t=>{
  const file=scratch(t),event=()=>({prevented:false,preventDefault(){this.prevented=true;}});
  // Pending load: quit waits for it, then unloads.
  let calls=[],quits=0,release;const gate=new Promise(resolve=>{release=resolve;});
  const slow={call:async message=>{calls.push(message.member);if(message.member==='run')await gate;return {body:message.member==='loadScript'?[3]:[true]};}};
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
