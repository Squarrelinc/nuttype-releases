// Fake KWin for tests: windows, a workspace that runs NutType's scripts, and a session bus that answers queries.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import dbus from 'dbus-next';

export const signal=()=>{const fns=[];return {connect:fn=>fns.push(fn),emit:(...args)=>fns.forEach(fn=>fn(...args))};};
// A fake KWin window: setting frameGeometry fires frameGeometryChanged, as KWin does. x11: an XWayland window, named as
// KWin names it (KWin::X11Window); otherwise as a Wayland one.
let ids=0;
export function fakeWindow(pid,caption,width,height,{x11=false}={}){
  const id=`{00000000-0000-4000-8000-${String(++ids).padStart(12,'0')}}`;
  const w={pid,caption,internalId:{toString:()=>id},toString:()=>`KWin::${x11?'X11Window':'XdgToplevelWindow'}(0x5559)`,resourceClass:`class-${pid}`,keepAbove:false,skipTaskbar:false,skipPager:false,skipSwitcher:false,frameGeometryChanged:signal(),captionChanged:signal(),_g:{x:10,y:10,width,height}};
  Object.defineProperty(w,'frameGeometry',{get:()=>({...w._g}),set:g=>{w._g={...g};w.frameGeometryChanged.emit();}});
  w.title=caption=>{w.caption=caption;w.captionChanged.emit();};
  w.resize=(width,height)=>{w._g={...w._g,width,height};w.frameGeometryChanged.emit();};
  return w;
}
// area.value: the first screen's work area; area.second, if set, the second's. reports: every callDBus call.
export function fakeKwin(windows,area){
  const workspace={windowList:()=>windows,windowAdded:signal(),windowRemoved:signal(),cursorPos:{x:0,y:0},cursorPosChanged:signal(),screenAt:point=>area.second&&point.x>=area.second.x?'second':'first',windowActivated:signal(),activeWindow:null,screensChanged:signal(),virtualScreenGeometryChanged:signal(),screens:['first','second'],activeScreen:'first',currentDesktop:'desk',
    clientArea:(option,screen,desktop)=>{assert.deepEqual([option,desktop],['max','desk']);return {...(screen==='second'?area.second:area.value)};}};
  const reports=[];
  return {workspace,KWin:{MaximizeArea:'max'},callDBus:(...args)=>reports.push(args),reports};
}
// NutType is :1.50 on the fake session bus, KWin :1.7.
export const KWIN=':1.7';
// What a loaded dock script sends NutType: at start, and after each drop.
export const barReport=(text,edge='bottom',at='0.5',{sender=KWIN,nonce=/"Bar","([0-9a-f]{32})"/.exec(text)[1]}={})=>new dbus.Message({type:dbus.MessageType.METHOD_CALL,serial:1,sender,path:'/com/squarrel/nuttype/KWin',interface:'com.squarrel.nuttype.KWin',member:'Bar',signature:'sss',body:[nonce,edge,at]});
// Fake KWin for queries: runs each loaded script in a fake workspace and sends its callDBus as `sender` would.
// unload(script) may delay or stall the unload; run(): 'stall' never runs the script.
export function queryBus({active,sender=()=>KWIN,owner=()=>KWIN,body,unload=async()=>{},run=()=>{}}={}){
  const bus={name:':1.50',handlers:[],sent:[],calls:[],scripts:new Map(),addMethodHandler:fn=>bus.handlers.push(fn),send:message=>bus.sent.push(message)};
  bus.call=async message=>{
    bus.calls.push([message.member,...message.body]);
    if(message.member==='GetNameOwner')return {body:[owner()]};
    if(message.member==='loadScript'){bus.scripts.set(7,fs.readFileSync(message.body[0],'utf8'));return {body:[7]};}
    if(message.member==='unloadScript')await unload(message.body[0]);
    if(message.member==='start'&&run()==='stall')return new Promise(()=>{});
    if(message.member==='start'){
      const kwin=fakeKwin([],{value:{x:0,y:0,width:1,height:1}});kwin.workspace.activeWindow=active();vm.runInNewContext(bus.scripts.get(7),kwin);
      for(const [to,path,iface,member,...args] of kwin.reports){assert.equal(to,bus.name);
        const reply=new dbus.Message({type:dbus.MessageType.METHOD_CALL,serial:1,sender:sender(),path,interface:iface,member,signature:'s'.repeat((body?body(args):args).length),body:body?body(args):args});
        setTimeout(()=>bus.handlers.forEach(fn=>fn(reply)),1);}
    }
    return {body:[true]};
  };
  return bus;
}
