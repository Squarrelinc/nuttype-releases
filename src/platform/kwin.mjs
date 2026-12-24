import dbus from 'dbus-next';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { placeBar, snapBar, validAnchor } from './bar.mjs';

// Wayland clients cannot place or raise their own windows. On KDE Plasma a KWin script, loaded at runtime and never
// saved to KWin's config, places NutType's dictation bar. Undo: quit (the script unloads).
export const BAR_TITLE='NutType controls',barMoving=(x,y)=>`${BAR_TITLE} (moving ${x},${y})`;
// Where the scripts answer: an object on NutType's own session-bus connection.
export const REPORT={path:'/com/squarrel/nuttype/KWin',iface:'com.squarrel.nuttype.KWin',member:'Active',bar:'Bar'};
const own=`const mine=w=>!!w&&w.pid===PID&&w.caption.indexOf(BAR)===0;`;
const consts=pid=>`const PID=${JSON.stringify(pid)},BAR=${JSON.stringify(BAR_TITLE)};`;

// KWin script text: this process's bar only (pid and title). Keep above, out of taskbar, pager and switcher. The bar sits
// at its anchor (src/platform/bar.mjs) on the cursor's screen, again after every resize, screen change or activation.
// While NutType titles it barMoving(x, y) it follows the cursor, held at that point of the bar; then it snaps to the nearest edge, and the script reports that
// anchor to bus name `to` with `nonce`. It reports once at start too, so NutType knows that the script runs. Wayland has no
// non-focusable toplevel: when KWin activates the bar (shown, clicked), focus goes straight back to the window the user
// was typing in, so dictation lands there.
export function dockScript(pid,anchor,to,nonce){
  return `${consts(pid)}
${own}
${placeBar}
${snapBar}
let anchor=${JSON.stringify({edge:anchor.edge,at:anchor.at})},moving=null;
const report=()=>callDBus(${JSON.stringify(to)},${JSON.stringify(REPORT.path)},${JSON.stringify(REPORT.iface)},${JSON.stringify(REPORT.bar)},${JSON.stringify(nonce)},anchor.edge,String(anchor.at));
const area=()=>workspace.clientArea(KWin.MaximizeArea,workspace.screenAt(workspace.cursorPos)||workspace.activeScreen,workspace.currentDesktop);
function place(w){
  if(moving)return;
  const g=w.frameGeometry,p=placeBar(area(),anchor,g.width,g.height);
  if(Math.abs(g.x-p.x)>0.5||Math.abs(g.y-p.y)>0.5)w.frameGeometry=p;
}
function follow(){
  const g=moving.w.frameGeometry,c=workspace.cursorPos;
  moving.w.frameGeometry={x:c.x-moving.x,y:c.y-moving.y,width:g.width,height:g.height};
}
let screen=null;
function track(){
  if(moving){follow();return;}
  const now=workspace.screenAt(workspace.cursorPos);if(now&&now!==screen){screen=now;all();}
}
function titled(w){
  const at=/\\(moving (\\d+),(\\d+)\\)/.exec(w.caption);
  if(at){moving={w:w,x:Number(at[1]),y:Number(at[2])};follow();return;}
  if(!moving)return;
  follow();moving=null;const g=w.frameGeometry;anchor=snapBar(area(),g.x+g.width/2,g.y+g.height/2);place(w);report();
}
function adopt(w){
  if(!mine(w))return;
  moving=null;w.keepAbove=true;w.skipTaskbar=true;w.skipPager=true;w.skipSwitcher=true;
  place(w);w.frameGeometryChanged.connect(()=>place(w));w.captionChanged.connect(()=>titled(w));
}
const all=()=>workspace.windowList().filter(mine).forEach(place);
let last=mine(workspace.activeWindow)?null:workspace.activeWindow;
workspace.windowActivated.connect(w=>{if(!mine(w)){if(w)last=w;all();return;}if(last&&!last.deleted)workspace.activeWindow=last;});
workspace.windowList().forEach(adopt);
workspace.windowAdded.connect(adopt);
workspace.windowRemoved.connect(w=>{if(moving&&moving.w===w)moving=null;});
workspace.cursorPosChanged.connect(track);
workspace.screensChanged.connect(all);
workspace.virtualScreenGeometryChanged.connect(all);
report();
`;
}

// One-shot query: the active window now, sent once to bus name `to` with `nonce`. NutType's bar counts as none.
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
// anchor(): the bar's place when the script loads. onMoved(anchor): the user dropped the bar there.
export function kwinDock({file,pid=process.pid,bus,callLimit=5000,anchor=()=>({edge:'bottom',at:0.5}),onMoved=()=>{}}){
  const name=`nuttype-dock-${pid}`,pending=new Map();let loaded=false,quitting=false,held=false,listening=false,placer,chain=Promise.resolve();
  // An answer counts only with its query's nonce and from the KWin owner read for that query: only KWin, or a KWin
  // script, can name the target.
  const onCall=msg=>{
    if(msg.path!==REPORT.path)return false;
    if(placer&&msg.member===REPORT.bar&&msg.interface===REPORT.iface&&msg.sender===placer.owner&&msg.signature==='sss'&&msg.body[0]===placer.nonce){
      const moved={edge:msg.body[1],at:Number(msg.body[2])};bus.send(dbus.Message.newMethodReturn(msg));
      if(placer.ready){placer.ready();placer.ready=undefined;}else if(validAnchor(moved))onMoved(moved);
      return true;
    }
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
    // KWin numbers a script by how many are loaded, so after an unload two can share one /Scripting/Script<id>, and run
    // there reaches only the older one. start runs every loaded script that does not run yet.
    await call('/Scripting','org.kde.kwin.Scripting','start');
  };
  const kwinOwner=async()=>{
    const [owner]=(await call('/org/freedesktop/DBus','org.freedesktop.DBus','GetNameOwner','s',['org.kde.KWin'],'org.freedesktop.DBus')).body;
    if(!bus.name)throw new Error('Session bus has no name.');
    return owner;
  };
  async function load(){
    // A NutType that crashed with this same process id left its script behind: drop it (inert, its windows are gone).
    try{
      const owner=await kwinOwner(),nonce=randomBytes(16).toString('hex');await drop();
      const ready=new Promise(resolve=>{placer={owner,nonce,ready:resolve};});
      await runScript(dockScript(pid,anchor(),bus.name,nonce),name,file);await timed(ready);loaded=true;
    }
    // Any failure: nothing of NutType's stays in KWin or on disk, and the next set(true) tries again.
    catch(error){placer=undefined;fs.rmSync(file,{force:true});await drop().catch(()=>{});throw error;}
  }
  async function unload(){loaded=false;placer=undefined;try{await drop();}finally{fs.rmSync(file,{force:true});}}
  const set=on=>{const run=chain.then(()=>on===loaded?undefined:on?load():unload());chain=run.catch(()=>{});return run;};
  // The active window now, asked of KWin each time, never cached: {id,pid,app,title,x11}, id '' when none. Rejects when KWin
  // cannot answer within limit ms; callers then refuse to paste. The answer returns the moment it arrives. Cleanup waits
  // for a later event-loop turn, so nothing runs between the answer and the key it guards; file removal and unload run
  // apart (each call bounded by callLimit), and neither failure stops the other or goes unhandled.
  async function query({limit=callLimit}={}){
    const nonce=randomBytes(16).toString('hex'),script=`nuttype-query-${pid}-${nonce.slice(0,12)}`,path=file.replace(/\.js$/,'')+`-query-${nonce.slice(0,12)}.js`;
    let done=false,started;
    const ask=async()=>{
      const owner=await kwinOwner();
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
    // Quit once: unload after any pending load settles and run also(), then quit again within limit ms whatever happens.
    // A second quit meanwhile waits too.
    holdQuit(event,app,limit=2000,also=async()=>{}){
      if(quitting&&!held)return false;event.preventDefault();if(held)return true;quitting=held=true;
      let timer;const deadline=new Promise(resolve=>{timer=setTimeout(resolve,limit);});
      Promise.race([Promise.allSettled([set(false),also()]),deadline]).finally(()=>{clearTimeout(timer);held=false;app.quit();});
      return true;
    },
  };
}
