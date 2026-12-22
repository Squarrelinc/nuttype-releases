import dbus from 'dbus-next';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';

// Wayland clients cannot place or raise their own windows. On KDE Plasma a KWin script, loaded at runtime and never
// saved to KWin's config, docks NutType's floating button and controls bar. Undo: quit (the script unloads).
export const DOCK_TITLE='NutType dictation button',BAR_TITLE='NutType controls';
// Where a query script answers: an object on NutType's own session-bus connection.
export const REPORT={path:'/com/squarrel/nuttype/KWin',iface:'com.squarrel.nuttype.KWin',member:'Active'};
const own=`const mine=w=>!!w&&w.pid===PID&&(w.caption===DOCK||w.caption===BAR);`;
const consts=pid=>`const PID=${JSON.stringify(pid)},DOCK=${JSON.stringify(DOCK_TITLE)},BAR=${JSON.stringify(BAR_TITLE)};`;

// KWin script text: windows of this process with the dock's or the bar's title only. Keep above, out of taskbar, pager
// and switcher. Dock: flush with the first screen's right work-area edge, vertically centered. Bar: centered 160 px above
// the bottom of the work area of the screen the user works on, as on Windows and X11. Again after every resize, screen
// change or activation. Wayland has no non-focusable toplevel: when KWin activates either window (shown, clicked), focus
// goes straight back to the window the user was typing in, so dictation pastes there.
export function dockScript(pid){
  return `${consts(pid)}
${own}
const area=s=>workspace.clientArea(KWin.MaximizeArea,s,workspace.currentDesktop);
function place(w){
  const g=w.frameGeometry,dock=w.caption===DOCK,a=area(dock?workspace.screens[0]:workspace.activeScreen);
  const x=dock?a.x+a.width-g.width:Math.round(a.x+(a.width-g.width)/2),y=dock?Math.round(a.y+(a.height-g.height)/2):a.y+a.height-160;
  if(Math.abs(g.x-x)>0.5||Math.abs(g.y-y)>0.5)w.frameGeometry={x:x,y:y,width:g.width,height:g.height};
}
function adopt(w){
  if(!mine(w))return;
  w.keepAbove=true;w.skipTaskbar=true;w.skipPager=true;w.skipSwitcher=true;
  place(w);w.frameGeometryChanged.connect(()=>place(w));
}
const all=()=>workspace.windowList().filter(mine).forEach(place);
let last=mine(workspace.activeWindow)?null:workspace.activeWindow;
workspace.windowActivated.connect(w=>{if(!mine(w)){if(w)last=w;all();return;}if(last&&!last.deleted)workspace.activeWindow=last;});
workspace.windowList().forEach(adopt);
workspace.windowAdded.connect(adopt);
workspace.screensChanged.connect(all);
workspace.virtualScreenGeometryChanged.connect(all);
`;
}

// One-shot query: the active window now, sent once to bus name `to` with `nonce`. NutType's dock and bar count as none.
// Kind: 'x11' for an XWayland window (KWin names its class X11Window; KWin 6.8 has no property for it), else 'wayland'.
export function queryScript(pid,to,nonce){
  return `${consts(pid)}
${own}
const w=workspace.activeWindow,ok=!!w&&!mine(w);
callDBus(${JSON.stringify(to)},${JSON.stringify(REPORT.path)},${JSON.stringify(REPORT.iface)},${JSON.stringify(REPORT.member)},${JSON.stringify(nonce)},ok?String(w.internalId):'',ok?String(w.pid):'',ok?String(w.resourceClass):'',ok?String(w.caption):'',ok?(/X11Window/.test(String(w))?'x11':'wayland'):'');
`;
}

// One answer, checked: six strings, an id KWin gives (a UUID in braces) or none, bounded text, a known kind. Bad: none.
const ID=/^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/i,NONE={id:'',pid:0,app:'',title:'',x11:false};
export function activeReport(msg){
  if(msg.member!==REPORT.member||msg.signature!=='ssssss')return NONE;
  const [,id,pid,app,title,kind]=msg.body;
  if(!(id===''&&pid===''&&kind===''||ID.test(id)&&/^\d{1,10}$/.test(pid)&&(kind==='x11'||kind==='wayland'))||app.length>256||title.length>4096)return NONE;
  return {id,pid:Number(pid)||0,app,title,x11:kind==='x11'};
}

// One KWin script per NutType process. set(on) calls run in order; file is the script's path (NutType's data folder).
// Each KWin call gets callLimit ms, so a stalled KWin never blocks later calls. A missing session bus rejects too.
export function kwinDock({file,pid=process.pid,bus,callLimit=5000}){
  const name=`nuttype-dock-${pid}`,pending=new Map();let loaded=false,quitting=false,listening=false,chain=Promise.resolve();
  // An answer counts only with its query's nonce and from the KWin owner read for that query: only KWin, or a KWin
  // script, can name the target.
  const onCall=msg=>{
    if(msg.path!==REPORT.path)return false;
    const query=pending.get(msg.body?.[0]),ok=!!query&&msg.sender===query.owner&&msg.interface===REPORT.iface;
    if(ok)query.resolve(activeReport(msg));
    bus.send(ok?dbus.Message.newMethodReturn(msg):dbus.Message.newError(msg,'org.freedesktop.DBus.Error.AccessDenied','Not KWin.'));
    return true;
  };
  // A broken connection is dropped: the next call opens a new one.
  const session=()=>{if(!bus){const b=bus=dbus.sessionBus();b.on('error',()=>{if(bus===b){bus=undefined;listening=false;}});}if(!listening){listening=true;bus.addMethodHandler(onCall);}return bus;};
  const timed=(promise,ms=callLimit)=>{let timer;return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('KWin did not answer.')),ms);})]).finally(()=>clearTimeout(timer));};
  const call=(path,iface,member,signature='',body=[],destination='org.kde.KWin')=>timed(session().call(new dbus.Message({destination,path,interface:iface,member,signature,body})));
  const drop=(script=name)=>call('/Scripting','org.kde.kwin.Scripting','unloadScript','s',[script]);
  // Async write: a slow disk never blocks the event loop, so a query's time limit covers the write too.
  const runScript=async(text,script,path)=>{
    await fs.promises.writeFile(path,text,{mode:0o600});
    const [id]=(await call('/Scripting','org.kde.kwin.Scripting','loadScript','ss',[path,script])).body;
    if(!(id>=0))throw new Error('KWin did not load the NutType script.');
    await call(`/Scripting/Script${id}`,'org.kde.kwin.Script','run');
  };
  async function load(){
    // A NutType that crashed with this same process id left its script behind: drop it (inert, its windows are gone).
    try{await drop();await runScript(dockScript(pid),name,file);loaded=true;}
    // Any failure: nothing of NutType's stays in KWin or on disk, and the next set(true) tries again.
    catch(error){fs.rmSync(file,{force:true});await drop().catch(()=>{});throw error;}
  }
  async function unload(){loaded=false;try{await drop();}finally{fs.rmSync(file,{force:true});}}
  const set=on=>{const run=chain.then(()=>on===loaded?undefined:on?load():unload());chain=run.catch(()=>{});return run;};
  // The active window now, asked of KWin each time, never cached: {id,pid,app,title,x11}, id '' when none. Rejects when KWin
  // cannot answer within limit ms; callers then refuse to paste. The answer returns the moment it arrives. Cleanup waits
  // for a later event-loop turn, so nothing runs between the answer and the key it guards; file removal and unload run
  // apart (each call bounded by callLimit), and neither failure stops the other or goes unhandled.
  async function query({limit=callLimit}={}){
    const nonce=randomBytes(16).toString('hex'),script=`nuttype-query-${pid}-${nonce.slice(0,12)}`,path=file.replace(/\.js$/,'')+`-query-${nonce.slice(0,12)}.js`;
    let done=false,started;
    const ask=async()=>{
      const [owner]=(await call('/org/freedesktop/DBus','org.freedesktop.DBus','GetNameOwner','s',['org.kde.KWin'],'org.freedesktop.DBus')).body;
      if(!bus.name)throw new Error('Session bus has no name.');
      if(done)throw new Error('KWin did not answer.');
      const answer=new Promise(resolve=>pending.set(nonce,{owner,resolve}));
      started=runScript(queryScript(pid,bus.name,nonce),script,path);
      return Promise.race([answer,started.then(()=>answer)]);
    };
    try{return await timed(ask(),limit);}
    finally{done=true;pending.delete(nonce);started?.catch(()=>{}).then(()=>setTimeout(()=>{fs.promises.rm(path,{force:true}).catch(()=>{});drop(script).catch(()=>{});},0));}
  }
  return {
    get loaded(){return loaded;},
    query,
    // True from the first quit on: main starts no new work, so nothing can veto the quit that follows the unload.
    get quitting(){return quitting;},
    set,
    // Quit once: unload after any pending load settles, then quit again within limit ms whatever KWin does.
    holdQuit(event,app,limit=2000){
      if(quitting)return false;quitting=true;event.preventDefault();
      let timer;const deadline=new Promise(resolve=>{timer=setTimeout(resolve,limit);});
      Promise.race([set(false).catch(()=>{}),deadline]).finally(()=>{clearTimeout(timer);app.quit();});
      return true;
    },
  };
}
