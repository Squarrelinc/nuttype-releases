import dbus from 'dbus-next';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { KeyMonitor } from './keyboard.mjs';
import { keysOf, isHold } from '../renderer/shortcut.mjs';

// KDE Wayland: the paste clipboard is Klipper's, plain strings over D-Bus (an app without keyboard focus cannot set the
// Wayland clipboard itself). Each call gets CLIP_WAIT ms; after V the target app gets SETTLE ms before the restore.
const KLIPPER={destination:'org.kde.klipper',path:'/klipper',interface:'org.kde.klipper.klipper'},CLIP_WAIT=2000,SETTLE=2500;
const within=(promise,limit)=>{let timer;return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('did not answer')),limit);})]).finally(()=>clearTimeout(timer));};
const SESSION='<node><interface name="org.freedesktop.portal.Session"><method name="Close"/><signal name="Closed"><arg type="a{sv}"/></signal></interface></node>';
const holds=bindings=>Object.values(bindings).some(value=>value&&isHold(keysOf(value)));
const ACCESS='NutType cannot read the keyboard, so hold shortcuts such as Control+Super do not work. Allow it with a udev rule, for example /etc/udev/rules.d/70-nuttype-input.rules containing: SUBSYSTEM=="input", KERNEL=="event*", ENV{ID_INPUT_KEYBOARD}=="1", TAG+="uaccess". Then log out and in again.';

// The paste clipboard on KDE Wayland (main's insertText and Copy), Klipper's: save the text, set the words, check they
// are still there (before Ctrl and before V, within the check's limit), then put the saved text back if the words are
// still there. Klipper missing or silent: refused. Never Electron's clipboard here. Klipper gives text only: an image or
// file copy comes back as its text form or an older text item, and that is what is put back.
export function klipperBoard(bus){
  const klipper=async(member,body=[],limit=CLIP_WAIT)=>{
    try{return (await within(bus.call(new dbus.Message({...KLIPPER,member,signature:'s'.repeat(body.length),body})),limit))?.body?.[0];}
    catch(error){throw new Error(`Klipper: ${error.message}`);}
  };
  const contents=limit=>klipper('getClipboardContents',[],limit);
  const refuse=promise=>promise.catch(error=>{throw new Error(`NutType cannot reach the KDE clipboard (${error.message}). Transcript saved; use Copy.`);});
  return {
    save:()=>refuse(contents()),
    put:text=>refuse(klipper('setClipboardContents',[text])),
    holds:async(text,limit)=>await refuse(contents(limit))===text,
    // pasted: V may have gone out, so the target app gets the full settle to read the words. skip: Copy wrote its own
    // text, so the clipboard stays as it is. Klipper ignores an empty set: an empty earlier clipboard is cleared instead.
    restore:async(saved,text,pasted,skip)=>{
      if(pasted)await new Promise(resolve=>setTimeout(resolve,SETTLE));
      if(skip?.aborted||await contents()!==text)return;
      await (saved?klipper('setClipboardContents',[saved]):klipper('clearClipboardContents'));
    },
    copy:text=>klipper('setClipboardContents',[text]).catch(error=>{throw new Error(`NutType cannot copy to the KDE clipboard (${error.message}).`);}),
  };
}
// Klipper on its own bus, for Copy before or without the desktop portal (main, KDE Wayland).
export function sessionKlipper(){const bus=dbus.sessionBus();bus.on('error',()=>{});return klipperBoard(bus);}

export class LinuxDesktop extends EventEmitter {
  // KDE Wayland only (KWin integration live): activeWindow asks KWin for the active window now (src/platform/kwin.mjs
  // query); persist keeps the input grant until revoked, behind the restore token in tokenFile. Elsewhere neither.
  constructor({activeWindow,persist=false,tokenFile}={}){super();this.activeWindow=activeWindow;this.persist=persist;this.tokenFile=tokenFile;this.bus=dbus.sessionBus();this.bus.on('error',error=>this.emit('warning',error.message));this.available=false;}
  async request(iface,method,args=[],options={}){
    const token=`nuttype_${randomBytes(8).toString('hex')}`;
    const unique=this.bus.name.slice(1).replaceAll('.','_');
    const requestPath=`/org/freedesktop/portal/desktop/request/${unique}/${token}`;
    const xml='<node><interface name="org.freedesktop.portal.Request"><method name="Close"/><signal name="Response"><arg type="u"/><arg type="a{sv}"/></signal></interface></node>';
    const object=await this.bus.getProxyObject('org.freedesktop.portal.Desktop',requestPath,xml);
    const response=object.getInterface('org.freedesktop.portal.Request');
    let timer;
    const result=new Promise((resolve,reject)=>{timer=setTimeout(()=>reject(new Error('Desktop permission request timed out.')),300000);response.once('Response',(code,data)=>{clearTimeout(timer);code===0?resolve(data):reject(Object.assign(new Error('Desktop permission declined. Use Copy transcript.'),{declined:code===1}));});});
    try{const [,data]=await Promise.all([iface[method](...args,{handle_token:new dbus.Variant('s',token),...(method==='CreateSession'?{session_handle_token:new dbus.Variant('s',`${token}_session`)}:{}),...options}),result]);return data;}
    catch(error){clearTimeout(timer);response.removeAllListeners('Response');await response.Close().catch(()=>{});throw error;}
  }
  async start(bindings){
    // Keyboard readable: shortcuts come from it, bind live, and holds work, portal or not. Otherwise the GlobalShortcuts portal, bound once.
    this.keys=new KeyMonitor((event,action)=>this.emit(event,action));
    if(this.keys.start(bindings))this.liveBind=true;else{this.keys=undefined;if(holds(bindings))this.notice=ACCESS;}
    try{
      const portal=await this.bus.getProxyObject('org.freedesktop.portal.Desktop','/org/freedesktop/portal/desktop');
      try{await portal.getInterface('org.freedesktop.host.portal.Registry').Register('com.squarrel.nuttype',{});}catch(error){throw new Error(`Install NutType Linux launcher before enabling shortcuts: ${error.message}`);}
      if(!this.keys){
        this.shortcuts=portal.getInterface('org.freedesktop.portal.GlobalShortcuts');
        const created=await this.request(this.shortcuts,'CreateSession');this.shortcutSession=created.session_handle.value;
        const keys=Object.entries(bindings).filter(([,value])=>value).map(([id,value])=>[id,{description:new dbus.Variant('s',`NutType ${id}`),preferred_trigger:new dbus.Variant('s',(value==='Escape'?'CTRL+LOGO+Escape':value).replaceAll('Super','LOGO').replaceAll('Control','CTRL'))}]);
        await this.request(this.shortcuts,'BindShortcuts',[this.shortcutSession,keys,'']);
        this.shortcuts.on('Activated',(session,id)=>{if(session===this.shortcutSession)this.emit('pressed',id);});
        this.shortcuts.on('Deactivated',(session,id)=>{if(session===this.shortcutSession)this.emit('released',id);});
      }
      this.remote=portal.getInterface('org.freedesktop.portal.RemoteDesktop');
      this.props=portal.getInterface('org.freedesktop.DBus.Properties');
      this.available=true;
      this.restoreInput();
    }catch(error){
      // Portal missing: keyboard shortcuts keep working; paste reports its own error when used.
      if(!this.keys)throw error;
      this.notice=`Desktop portal unavailable, so NutType cannot paste: ${error.message}`;
    }
  }
  // RemoteDesktop version 2 and later keep a grant until revoked (persist_mode 2) behind a single-use restore token.
  async persists(){if(!this.persist)return false;try{return (await this.props.Get('org.freedesktop.portal.RemoteDesktop','version')).value>=2;}catch{return false;}}
  readToken(){try{const token=JSON.parse(fs.readFileSync(this.tokenFile,'utf8')).restoreToken;return typeof token==='string'&&token.length>0&&token.length<=1024?token:undefined;}catch{return undefined;}}
  // Portal token, not a secret, but private to this user: mode 0600, written whole, never logged. No token: file removed.
  saveToken(token){
    if(!this.tokenFile)return;
    if(typeof token!=='string'||!token||token.length>1024){fs.rmSync(this.tokenFile,{force:true});return;}
    const temp=`${this.tokenFile}.${process.pid}.tmp`;fs.writeFileSync(temp,JSON.stringify({restoreToken:token}),{mode:0o600});fs.renameSync(temp,this.tokenFile);
  }
  // Permission revoked (the portal closes the session): forgotten, so a paste asks again before it reaches Klipper.
  async watchSession(handle){try{(await this.bus.getProxyObject('org.freedesktop.portal.Desktop',handle,SESSION)).getInterface('org.freedesktop.portal.Session').on('Closed',()=>{if(this.remoteSession===handle)this.remoteSession=undefined;});}catch{}}
  async closeSession(handle){try{const obj=await this.bus.getProxyObject('org.freedesktop.portal.Desktop',handle);await obj.getInterface('org.freedesktop.portal.Session').Close();}catch{}}
  // Permission granted before: restore it without a prompt. Only a refusal (portal code 1, or no keyboard) forgets the
  // token, and only if no newer grant replaced it; a failure, bus error or quit keeps it. Settings then enables input.
  restoreInput(){
    const token=this.persist?this.readToken():undefined;if(!token)return Promise.resolve();
    return this.enableInput(token).catch(error=>{try{if(error.declined&&this.readToken()===token)this.saveToken();}catch{}});
  }
  // token: restore an earlier grant; refused (no prompt) when the portal cannot persist. One request at a time, so a
  // restore at start and a grant from Settings never show two dialogs or race on the token.
  enableInput(token){const run=(this.inputQueue??Promise.resolve()).then(()=>this.grantInput(token));this.inputQueue=run.catch(()=>{});return run;}
  async grantInput(token){
    if(!this.remote)throw new Error('Linux input portal unavailable.');
    const persist=await this.persists();
    if(token&&!persist)throw new Error('Desktop portal cannot restore input permission.');
    const created=await this.request(this.remote,'CreateSession'),session=created.session_handle.value;
    try{
      await this.request(this.remote,'SelectDevices',[session],{types:new dbus.Variant('u',1),...(persist?{persist_mode:new dbus.Variant('u',2)}:{}),...(token?{restore_token:new dbus.Variant('s',token)}:{})});
      const result=await this.request(this.remote,'Start',[session,'']);
      if(!(result.devices?.value&1))throw Object.assign(new Error('Keyboard permission not granted.'),{declined:true});
      if(persist)this.saveToken(result.restore_token?.value);
    }catch(error){await this.closeSession(session);throw error;}
    await this.watchSession(session);
    const old=this.remoteSession;this.remoteSession=session;if(old)await this.closeSession(old);
    return true;
  }
  // KDE Wayland (KWin live): Klipper is the paste clipboard (klipperBoard).
  get clipboard(){return this.activeWindow?klipperBoard(this.bus):undefined;}
  // KDE Plasma: KWin names the active window, so the target is checked as on Windows. Elsewhere, or when KWin does not
  // answer, Wayland hides it: unverified, so dictation is never pasted on its own.
  // No keyboard grant: refused before anything reaches the clipboard.
  inputReady(){if(!this.remoteSession)throw new Error('Enable desktop input permission in Settings, or use Copy transcript.');}
  async context(){
    const active=await this.activeWindow?.().catch(()=>undefined);
    if(active)return {app:active.app,title:active.title,window:active.id||'0',nativeContext:true};
    return {app:'',title:'',nativeContext:false,window:'wayland-focus',warning:'Wayland does not expose focused field context. Review target before insertion.'};
  }
  // blocked(window,limit): true for an excluded app or title, checked at each check on KWin's fresh answer (titles change,
  // as tabs do); window is undefined without KWin. It may be async, must finish within limit ms (what the check has left)
  // and may throw its own refusal (main: the clipboard lost the words).
  // signal: Cancel; checked after each answer, so a cancel during a check sends no Ctrl, or no V (Ctrl released).
  // sent: called right before V goes down, so the restore waits for the target app whatever the V or release calls do.
  async paste(context={},blocked=()=>false,signal,sent=()=>{}){
    // KDE: asked of KWin now, before Ctrl and again before V, each answer used at once. With Ctrl down the ask gets
    // 500 ms, so a stalled KWin never turns the user's typing into shortcuts. Not answered: refused, Ctrl released.
    // Without KWin the compositor owns focus: a visible user action (Paste on the bar) authorizes the paste.
    // Cancel ends a check at once: nothing waits on a stalled KWin or Klipper check before the clean-up.
    const cancelled=new Promise((_,reject)=>{const stop=()=>reject(new Error('Cancelled.'));if(signal?.aborted)stop();else signal?.addEventListener('abort',stop,{once:true});});cancelled.catch(()=>{});
    const check=async limit=>{
      const end=limit&&performance.now()+limit;
      let now;if(this.activeWindow){try{now=await Promise.race([this.activeWindow({limit}),cancelled]);}catch(error){if(signal?.aborted)throw error;throw new Error(`Cannot confirm the target window: ${error.message} Transcript saved.`);}}
      if(context.window!==(now?now.id:'wayland-focus'))throw new Error('Target changed. Transcript saved.');
      if(await Promise.race([blocked(now,end&&Math.max(1,end-performance.now())),cancelled]))throw new Error('Target is unavailable or sensitive. Transcript saved; use Copy.');
      if(signal?.aborted)throw new Error('Cancelled.');
    };
    await check();
    if(!this.remoteSession)throw new Error('Enable desktop input permission in Settings, or use Copy transcript.');
    // Each key call gets CLIP_WAIT ms, so a silent portal never holds the clipboard turn. A key that failed may still be
    // down: V and Ctrl are released (each limited too).
    const session=this.remoteSession,key=(code,down)=>within(this.remote.NotifyKeyboardKeycode(session,{},code,down),CLIP_WAIT).catch(error=>{throw new Error(`Desktop input: ${error.message}. Transcript saved.`);});
    // A V-down that failed or timed out may still be delivered later: sent() comes first, so the restore always waits.
    let v=false,failure;
    try{await key(29,1);await check(500);v=true;sent();await key(47,1);await key(47,0);v=false;}
    catch(error){failure=error;if(v)await key(47,0).catch(()=>{});}
    await key(29,0).catch(error=>{failure??=error;});
    if(failure)throw failure;
    return true;
  }
  async bind(bindings){if(this.keys){this.keys.bind(bindings);return true;}throw new Error(holds(bindings)?ACCESS:'Restart NutType after changing Linux portal shortcuts.');}
  async close(){
    this.keys?.close();
    for(const session of [this.shortcutSession,this.remoteSession].filter(Boolean))await this.closeSession(session);
    this.bus.disconnect();
  }
}
