import dbus from 'dbus-next';
import fs from 'node:fs';

// Wayland clients cannot place or raise their own windows. On KDE Plasma a KWin script, loaded at runtime and never
// saved to KWin's config, docks NutType's floating button. Undo: turn the button off or quit (the script unloads).
export const DOCK_TITLE='NutType dictation button';

// KWin script text: windows of this process with the dock's title only. Keep above, out of taskbar, pager and switcher,
// flush with the first screen's right work-area edge and vertically centered, again after every resize or screen change.
// Wayland has no non-focusable toplevel: when KWin activates the dock (shown, clicked), focus goes straight back to
// the window the user was typing in, so dictation pastes there.
export function dockScript(pid,title=DOCK_TITLE){
  return `const PID=${JSON.stringify(pid)},TITLE=${JSON.stringify(title)};
const mine=w=>!!w&&w.pid===PID&&w.caption===TITLE;
function dock(w){
  const a=workspace.clientArea(KWin.MaximizeArea,workspace.screens[0],workspace.currentDesktop),g=w.frameGeometry;
  const x=a.x+a.width-g.width,y=Math.round(a.y+(a.height-g.height)/2);
  if(Math.abs(g.x-x)>0.5||Math.abs(g.y-y)>0.5)w.frameGeometry={x:x,y:y,width:g.width,height:g.height};
}
function adopt(w){
  if(!mine(w))return;
  w.keepAbove=true;w.skipTaskbar=true;w.skipPager=true;w.skipSwitcher=true;
  dock(w);w.frameGeometryChanged.connect(()=>dock(w));
}
const all=()=>workspace.windowList().filter(mine).forEach(dock);
let last=mine(workspace.activeWindow)?null:workspace.activeWindow;
workspace.windowActivated.connect(w=>{if(!mine(w)){if(w)last=w;return;}if(last&&!last.deleted)workspace.activeWindow=last;});
workspace.windowList().forEach(adopt);
workspace.windowAdded.connect(adopt);
workspace.screensChanged.connect(all);
workspace.virtualScreenGeometryChanged.connect(all);
`;
}

// One KWin script per NutType process. set(on) calls run in order; file is the script's path (NutType's data folder).
// Each KWin call gets callLimit ms, so a stalled KWin never blocks later calls. A missing session bus rejects too.
export function kwinDock({file,pid=process.pid,bus,callLimit=5000}){
  const name=`nuttype-dock-${pid}`;let loaded=false,quitting=false,chain=Promise.resolve();
  const session=()=>{if(!bus){bus=dbus.sessionBus();bus.on('error',()=>{});}return bus;};
  const call=async(path,iface,member,signature='',body=[])=>{
    const reply=session().call(new dbus.Message({destination:'org.kde.KWin',path,interface:iface,member,signature,body}));
    let timer;
    try{return await Promise.race([reply,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('KWin did not answer.')),callLimit);})]);}
    finally{clearTimeout(timer);}
  };
  const drop=()=>call('/Scripting','org.kde.kwin.Scripting','unloadScript','s',[name]);
  async function load(){
    try{
      fs.writeFileSync(file,dockScript(pid),{mode:0o600});
      // A NutType that crashed with this same process id left its script behind: drop it (inert, its windows are gone).
      await drop();
      const [id]=(await call('/Scripting','org.kde.kwin.Scripting','loadScript','ss',[file,name])).body;
      if(!(id>=0))throw new Error('KWin did not load the dock script.');
      await call(`/Scripting/Script${id}`,'org.kde.kwin.Script','run');
      loaded=true;
    // Any failure: nothing of NutType's stays in KWin or on disk, and the next set(true) tries again.
    }catch(error){fs.rmSync(file,{force:true});await drop().catch(()=>{});throw error;}
  }
  async function unload(){loaded=false;try{await drop();}finally{fs.rmSync(file,{force:true});}}
  const set=on=>{const run=chain.then(()=>on===loaded?undefined:on?load():unload());chain=run.catch(()=>{});return run;};
  return {
    get loaded(){return loaded;},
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
