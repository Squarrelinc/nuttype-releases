import dbus from 'dbus-next';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { KeyMonitor } from './keyboard.mjs';
import { joinIBus } from './ibus.mjs';
import { keysOf, isHold } from '../renderer/shortcut.mjs';

// KDE Wayland: Copy goes to Klipper, plain strings over D-Bus (an app without keyboard focus cannot set the Wayland
// clipboard itself). Paste never touches a clipboard there: it types (LinuxDesktop.type). Each call gets LIMIT ms.
const KLIPPER={destination:'org.kde.klipper',path:'/klipper',interface:'org.kde.klipper.klipper'},LIMIT=2000;
const within=(promise,limit)=>{let timer;return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('did not answer')),limit);})]).finally(()=>clearTimeout(timer));};
// Rejects once signal aborts, so Cancel never waits on a stalled check.
const abortion=signal=>{const promise=new Promise((_,reject)=>{const stop=()=>reject(new Error('Cancelled.'));if(signal?.aborted)stop();else signal?.addEventListener('abort',stop,{once:true});});promise.catch(()=>{});return promise;};
const SESSION='<node><interface name="org.freedesktop.portal.Session"><method name="Close"/><signal name="Closed"><arg type="a{sv}"/></signal></interface></node>';
const holds=bindings=>Object.values(bindings).some(value=>value&&isHold(keysOf(value)));
const ACCESS='NutType cannot read the keyboard, so hold shortcuts such as Control+Super do not work. You can allow it with a udev rule. Warning: any program you run can then read every key you press, and send key events as if you pressed them (README, Linux integration). The rule goes in a file, for example /etc/udev/rules.d/70-nuttype-input.rules containing: SUBSYSTEM=="input", KERNEL=="event*", ENV{ID_INPUT_KEY}=="1", TAG+="uaccess". Then log out and in again.';

// Copy on KDE Wayland (main's Copy): the text set on Klipper. Klipper missing or silent: refused. Never Electron's clipboard here.
export function klipperBoard(bus){
  return {copy:async text=>{
    try{await within(bus.call(new dbus.Message({...KLIPPER,member:'setClipboardContents',signature:'s',body:[text]})),LIMIT);}
    catch(error){throw new Error(`NutType cannot copy to the KDE clipboard (Klipper: ${error.message}).`);}
  }};
}
// Klipper on its own bus, for Copy before or without the desktop portal (main, KDE Wayland).
export function sessionKlipper(){const bus=dbus.sessionBus();bus.on('error',()=>{});return klipperBoard(bus);}

// Typing on KDE Wayland: control characters (line breaks, tabs) become one space per run, so no Return or Tab goes out.
export const typable=text=>text.replace(/[\x00-\x1f\x7f-\x9f]+/g,' ');
// X keysym of a code point: printable ASCII and Latin-1 are their own keysym, everything else the Unicode keysym.
export const keysym=cp=>cp>=0x20&&cp<=0x7e||cp>=0xa0&&cp<=0xff?cp:0x01000000+cp;
// Caps Lock, from the keyboard LEDs KWin drives (sysfs, readable by every user): any one on. No readable LED: off.
export function capsLock(dir='/sys/class/leds'){
  let names=[];try{names=fs.readdirSync(dir).filter(name=>name.endsWith('::capslock'));}catch{}
  return names.some(name=>{try{return fs.readFileSync(path.join(dir,name,'brightness'),'utf8').trim()!=='0';}catch{return false;}});
}
// One KDE setting, read as KConfig reads it, every run: the user's file over the system ones (XDG_CONFIG_DIRS), an entry
// or group marked [$i] (immutable) final. No file or entry: undefined. Not a full KConfig parser: any other [ line ends
// the group, and any [$…] option on the key counts.
function kconfig(file,group,key,env){
  const dirs=[env.XDG_CONFIG_HOME||path.join(env.HOME??'','.config'),...(env.XDG_CONFIG_DIRS||'/etc/xdg').split(':').filter(Boolean)];
  let value;
  for(const dir of dirs.reverse()){
    let text,inside=false,fixed=false,locked=false;try{text=fs.readFileSync(path.join(dir,file),'utf8');}catch{continue;}
    for(const line of text.split(/\r?\n/).map(line=>line.trim())){
      if(line.startsWith('[')){fixed=line===`[${group}][$i]`;inside=fixed||line===`[${group}]`;continue;}
      const entry=/^(\w+)((?:\[\$[^\]]*\])*)\s*=(.*)$/.exec(line);if(inside&&entry?.[1]===key){value=entry[3].trim();locked=entry[2].includes('i')||fixed;}
    }
    if(locked)break;
  }
  return value;
}
// KDE Sticky Keys (KWin's stickykeys plugin: kaccessrc, [Keyboard] StickyKeys, off by default) latches or locks a
// modifier after its key goes up, which the keyboard never shows. Fails safe: any value but empty, false, off, no or 0 is on.
export function stickyKeys(env=process.env){const value=kconfig('kaccessrc','Keyboard','StickyKeys',env);return !!value&&!/^(false|off|no|0)$/i.test(value);}
// IBus is the input method KWin starts (System Settings, Virtual Keyboard), by its launcher.
export function ibusSet(env=process.env){return /ibus/i.test(kconfig('kwinrc','Wayland','InputMethod',env)??'');}
// KWin's keysym typing (fakeinputbackend.cpp) is right from 6.6.6: 6.4 has none (the portal maps through a US keymap),
// 6.5 drops keysyms off the active layout, 6.6.0 to 6.6.5 clear Caps Lock and the layout for each key.
const KWIN_TYPES=[6,6,6];
const older=(a,b)=>{const i=a.findIndex((n,j)=>n!==b[j]);return i>=0&&a[i]<b[i];};
// COMMIT: characters per IBus commit; Wayland messages hold 4096 bytes, a character takes up to 4.
const CHECK_EVERY=20,KEY_WAIT=2000,COMMIT=500;
// Typing through an input method (LinuxDesktop.inputMethod): the Shift key's keysym, the characters a US layout types
// with Shift, and the ms waited after each Shift change.
const SHIFT=0xffe1,US_SHIFTED=/[A-Z~!@#$%^&*()_+{}|:"<>?]/,SHIFT_WAIT=30;
const flip=c=>/^[a-z]$/.test(c)?c.toUpperCase():/^[A-Z]$/.test(c)?c.toLowerCase():c;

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
  // Permission revoked (the portal closes the session): forgotten, so a paste asks again before any key goes out.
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
  // KDE Plasma: KWin names the active window, so the target is checked as on Windows. Elsewhere, or when KWin does not
  // answer, Wayland hides it: unverified, so dictation is never pasted on its own.
  // No keyboard grant: refused before anything reaches the clipboard.
  inputReady(){if(!this.remoteSession)throw new Error('Enable desktop input permission in Settings, or use Copy transcript.');}
  async context(){
    const active=await this.activeWindow?.().catch(()=>undefined);
    if(active)return {app:active.app,title:active.title,window:active.id||'0',nativeContext:true};
    return {app:'',title:'',nativeContext:false,window:'wayland-focus',warning:'Wayland does not expose focused field context. Review target before insertion.'};
  }
  // The target now: on KDE asked of KWin (each answer used at once), the window dictation started in; without KWin the
  // compositor owns focus, and a visible user action (Paste on the bar) authorizes the input. blocked(window,limit): true
  // for an excluded app or title, checked on KWin's fresh answer (titles change, as tabs do); window is undefined without
  // KWin. It may be async and must finish within limit ms (what the check has left). cancelled (abortion(signal)) ends
  // the check at once. Returns KWin's answer.
  async target(context,blocked,signal,cancelled,limit){
    const end=limit&&performance.now()+limit;
    let now;if(this.activeWindow){try{now=await Promise.race([this.activeWindow({limit}),cancelled]);}catch(error){if(signal?.aborted)throw error;throw new Error(`Cannot confirm the target window: ${error.message} Transcript saved.`);}}
    if(context.window!==(now?now.id:'wayland-focus'))throw new Error('Target changed. Transcript saved.');
    if(await Promise.race([blocked(now,end&&Math.max(1,end-performance.now())),cancelled]))throw new Error('Target is unavailable or sensitive. Transcript saved; use Copy.');
    if(signal?.aborted)throw new Error('Cancelled.');
    return now;
  }
  // Ctrl+V through the portal, off KDE (main: Electron's clipboard holds the words). blocked: as in target(), and may
  // throw its own refusal (main: the clipboard lost the words). signal: Cancel; checked after each answer, so a cancel
  // during a check sends no Ctrl, or no V (Ctrl released). sent: called right before V goes down, so the restore waits
  // for the target app whatever the V or release calls do.
  async paste(context={},blocked=()=>false,signal,sent=()=>{}){
    const cancelled=abortion(signal),check=limit=>this.target(context,blocked,signal,cancelled,limit);
    await check();
    if(!this.remoteSession)throw new Error('Enable desktop input permission in Settings, or use Copy transcript.');
    // Each key call gets LIMIT ms. A key that failed may still be down: V and Ctrl are released (each limited too).
    const session=this.remoteSession,key=(code,down)=>within(this.remote.NotifyKeyboardKeycode(session,{},code,down),LIMIT).catch(error=>{throw new Error(`Desktop input: ${error.message}. Transcript saved.`);});
    // A V-down that failed or timed out may still be delivered later: sent() comes first, so the restore always waits.
    let v=false,failure;
    try{await key(29,1);await check(500);v=true;sent();await key(47,1);await key(47,0);v=false;}
    catch(error){failure=error;if(v)await key(47,0).catch(()=>{});}
    await key(29,0).catch(error=>{failure??=error;});
    if(failure)throw failure;
    return true;
  }
  // KDE Wayland (KWin live): main types instead of pasting, so no clipboard is read or written and only the transcript
  // can arrive (a paste raced any other copy, such as a password manager's, that landed before the target read it).
  get types(){return !!this.activeWindow;}
  // Keys from the keyboard monitor, read now: {held, presses} (KeyMonitor.keyState). No readable keyboard, or one it may
  // not read: undefined (unknown).
  keyState(full){return this.keys?.keyState(full);}
  // KWin's version, [major, minor, patch], asked once (supportInformation); a failure is asked again next time.
  kwinVersion(){
    return this.kwinAsk??=within(this.bus.call(new dbus.Message({destination:'org.kde.KWin',path:'/KWin',interface:'org.kde.KWin',member:'supportInformation'})),LIMIT)
      .then(reply=>{const v=/KWin version: (\d+)\.(\d+)\.(\d+)/.exec(reply?.body?.[0]??'');if(!v)throw new Error('no KWin version');return v.slice(1).map(Number);})
      .catch(error=>{this.kwinAsk=undefined;throw error;});
  }
  caps(){return capsLock();}
  usesIBus(){return ibusSet();}
  // The input method active in the target: 'ibus', 'other' (fcitx, an on-screen keyboard) or '' (KWin has none set, or
  // no text field is in use). It takes every typed key and sends it back later, with the modifiers it last heard of.
  // KWin's own Shift for a typed capital or "?" lasts one key call and is gone before that key comes back, so the letter
  // arrives small and the next ones shifted ("In our" as "iN OUR", "," as "<"). IBus therefore inserts the text itself
  // (src/platform/ibus.mjs). For any other, typing presses Shift as a key of its own around each run of shifted
  // characters, as a keyboard does, and waits SHIFT_WAIT ms after each Shift change for the input method to catch up.
  async inputMethod(){
    // available: KWin has an input method set (only that one may take keys). active alone is true for any focused text field.
    for(const property of ['available','active'])if(!(await this.ask('org.kde.KWin','/VirtualKeyboard','org.freedesktop.DBus.Properties','Get','ss',['org.kde.kwin.VirtualKeyboard',property])).value)return '';
    return this.usesIBus()?'ibus':'other';
  }
  ask(destination,path,iface,member,signature,body){return within(this.bus.call(new dbus.Message({destination,path,interface:iface,member,signature,body})),LIMIT).then(reply=>reply.body[0]);}
  // shortcut: which characters need Shift is known for the US layout only; with another layout typing is refused while
  // an input method other than IBus is active. Upgrade with an xkb keymap lookup if users ask.
  async plainUS(){
    // KWin lists (short name, the user's label, xkb description) per layout: only the description tells plain US from
    // its variants ("English (US, intl., with dead keys)"). KWin translates it, so a desktop in another language is refused.
    const layouts=['org.kde.keyboard','/Layouts','org.kde.KeyboardLayouts'],layout=(await this.ask(...layouts,'getLayoutsList'))[await this.ask(...layouts,'getLayout')];
    return layout?.[2]==='English (US)';
  }
  // At quit: IBus gets the user's input source back.
  async leaveIBus(){const ibus=this.ibus;this.ibus=undefined;await ibus?.leave();}
  // Types text into the target through the portal, one keysym down and up per character, the clipboard untouched.
  // KWin's fake input keeps the modifiers the user holds, so a typed v while Ctrl is down arrives as Ctrl+V; any key
  // may be a modifier (Caps Lock as Ctrl), so every key counts. Refused before the first key: KWin before 6.6.6
  // (KWIN_TYPES), Sticky Keys on, keys unknown (a keyboard NutType cannot read), a key still held (or a keyboard's
  // state still unknown) after KEY_WAIT ms, a key pressed while it waited, a character beyond U+FFFF (Chromium apps drop them), anything but printable ASCII for an XWayland window
  // (X apps drop keys the keymap lacks). Any key press after the first read stops typing at once, even one already
  // released (counted from the keyboard's event queue): the last key may have combined with it, and the error says so.
  // That press is caught, not prevented: a press in the gap between the read before a key and KWin applying that key
  // combines with that one key (README). The target is checked before the first key, every CHECK_EVERY characters and
  // after the last; a change, a silent KWin or Cancel stops at once, and the error says how far typing got. Caps Lock on
  // (LED): ASCII letters go out inverted, so they arrive as written.
  // IBus on in the target's text field: no keys; IBus inserts the text itself (src/platform/ibus.mjs), COMMIT characters
  // at a time, each after the same checks.
  async type(text,context={},blocked=()=>false,signal,before){
    const chars=[...typable(text)],cancelled=abortion(signal),wait=ms=>Promise.race([new Promise(resolve=>setTimeout(resolve,ms)),cancelled]);
    const unknown=()=>{const names=[...this.keys?.unreadable??[]].join(', ');return new Error(`NutType cannot read every keyboard or device with a Ctrl, Alt, Shift or Super key${names?` (${names})`:''}, so typing could run shortcuts. Transcript saved; use Copy.`);};
    const HELD='A key is held, or NutType cannot tell yet, so typing could run shortcuts. Transcript saved; use Copy.';
    const PRESSED='A key was pressed before typing began, so typing could run shortcuts. Transcript saved; use Copy.';
    // Each read may run a shortcut: Escape there (Cancel) wins over the key it pressed.
    const read=full=>{const now=this.keyState(full);if(signal?.aborted)throw new Error('Cancelled.');return now;};
    // Read before the first wait, so a key pressed during any wait counts (Ctrl+A or Tab there moves the selection or
    // field). before: the caller's read, from before its own waits (null: unreadable then).
    const first=before===undefined?read(true):before;
    // Every wait comes before the target check: after it, nothing is awaited until the first key.
    const version=await Promise.race([this.kwinVersion(),cancelled]).catch(error=>{if(signal?.aborted)throw error;});
    if(!version)throw new Error('NutType cannot read the KDE Plasma version, so it cannot tell whether typing works here. Transcript saved; use Copy.');
    if(older(version,KWIN_TYPES))throw new Error('KDE Plasma 6.6.6 or later is needed for NutType to type (older KWin types wrong or missing characters). Transcript saved; use Copy.');
    if(stickyKeys())throw new Error('Sticky Keys is on: transcript saved, use Copy.');
    if(!first)throw unknown();
    for(const end=performance.now()+KEY_WAIT;;await wait(20)){
      const now=read();if(!now)throw unknown();if(now.presses!==first.presses)throw new Error(PRESSED);if(!now.held)break;
      if(performance.now()>end)throw new Error(HELD);
    }
    // Asked before the target check and the last key read, so a key pressed while KWin answers still counts.
    // Through an input method other than IBus, characters the layout lacks (é, —, curly quotes) never arrive: KWin's one-key keymap for
    // them is gone before the key comes back. Refused, not typed with holes.
    const ascii=chars.every(c=>c>=' '&&c<='~');
    const refuse=(text,reason)=>{throw Object.assign(new Error(`${text} Transcript saved; use Copy.`),{reason});};
    const method=()=>Promise.race([(async()=>{
      const via=await this.inputMethod();if(via!=='other')return via;
      if(!await this.plainUS())refuse('An input method is active and the keyboard layout is not English (US), so NutType cannot type capitals or punctuation right here.','an input method is active and the keyboard layout is not English (US)');
      if(!ascii)refuse('An input method is active, and through it NutType can type plain ASCII only (no accents, dashes or curly quotes).','an input method is active, which takes plain ASCII only');
      return via;
    })(),cancelled]).catch(error=>{if(signal?.aborted||error.reason)throw error;refuse(`NutType cannot tell whether an input method is active (KWin: ${error.message}).`,'KWin did not say whether an input method is active');});
    let im=await method(),shift=false;
    if(im!=='ibus'&&chars.some(c=>c.codePointAt(0)>0xffff))throw new Error('NutType cannot type emoji or other characters beyond U+FFFF on KDE. Transcript saved; use Copy.');
    const now=await this.target(context,blocked,signal,cancelled,LIMIT);
    if(now?.x11&&!ascii)throw new Error('This app runs under XWayland, which takes plain ASCII typing only. Transcript saved; use Copy.');
    if(!this.remoteSession)throw new Error('Enable desktop input permission in Settings, or use Copy transcript.');
    const start=read(true);if(!start)throw unknown();if(start.presses!==first.presses)throw new Error(PRESSED);if(start.held)throw new Error(HELD);
    const session=this.remoteSession,key=(sym,down)=>within(this.remote.NotifyKeyboardKeysym(session,{},sym,down),LIMIT);
    let n=0,caps=this.caps();
    const stop=reason=>new Error(reason==='Cancelled.'?reason:`Stopped: ${reason} after ${n} characters. Transcript saved.`);
    const pressed=full=>{const now=this.keyState(full);return !now||now.held||now.presses!==first.presses;};
    const COMBINED='a key you pressed may have combined with the typed text';
    const CAME_ON='an input method came on, so the last characters may be wrong,';
    if(im==='ibus'){
      await (this.ibus??=joinIBus()).insert(async(commit,holds)=>{
        while(n<chars.length){
          const halt=reason=>n?stop(reason):new Error(`Not inserted: ${reason}. Transcript saved; use Copy.`);
          // IBus drops text without a word when no text field has the focus or another source is on.
          if(await this.inputMethod().catch(()=>'')!=='ibus')throw halt('the text field lost focus');
          if(!await holds())throw halt('the input source changed');
          try{await this.target(context,blocked,signal,cancelled,LIMIT);}catch(error){throw signal?.aborted?stop('Cancelled.'):n?stop('target changed'):error;}
          // The user may take the permission back during any of these waits.
          if(!this.remoteSession)throw halt('desktop input permission is off');
          const now=pressed(true);if(signal?.aborted)throw stop('Cancelled.');if(now)throw n?stop('a key was pressed'):new Error(PRESSED);
          const part=chars.slice(n,n+COMMIT);commit(part.join(''));n+=part.length;
        }
      });
      // Again after the last part: a focus lost just before it means IBus dropped it.
      if(await this.inputMethod().catch(()=>'')!=='ibus'&&!signal?.aborted)throw new Error('The text field lost focus while NutType inserted text, so some may be missing. Transcript saved.');
    }
    // Shift as a key (input method other than IBus active): down before a run of shifted characters, up after it. True when it changed
    // and waited: the target and the keys are then checked again before the next key. The flag clears only once the
    // release went out, so a failed release is sent again at the end.
    const setShift=async down=>{if(shift===down)return false;shift=true;await key(SHIFT,down?1:0);shift=down;await wait(SHIFT_WAIT);return true;};
    // The read may run Escape (Cancel): no key goes out after it, and Cancel wins over the press.
    const guard=full=>{const combined=pressed(full);if(signal?.aborted)throw stop('Cancelled.');if(combined)throw stop(COMBINED);};
    const failed=error=>stop(signal?.aborted?'Cancelled.':error.reason??`desktop input ${error.message}`);
    try{
    for(;n<chars.length;n++){
      // Every wait first (Shift up, the input method, Shift for this character), then the target, then the keys: nothing
      // is awaited between the key read and the key it guards.
      let check=n>0&&n%CHECK_EVERY===0;
      // An input method that came on since the last check may have changed those characters. One that went off: plain keys.
      try{if(check){
        await setShift(false);const now=await method();if(now&&now!==im)throw Object.assign(new Error(),{reason:CAME_ON});
        im=now;caps=this.caps();
      }}catch(error){throw failed(error);}
      const c=caps?flip(chars[n]):chars[n],sym=keysym(c.codePointAt(0));
      // Shift goes down only with no key held and no Cancel, as a character does (Ctrl+Shift may be a shortcut).
      const down=!!im&&US_SHIFTED.test(c);if(down&&!shift)guard(n%CHECK_EVERY===0);
      try{if(await setShift(down))check=true;}catch(error){throw failed(error);}
      if(check)try{await this.target(context,blocked,signal,cancelled,LIMIT);}catch{throw stop(signal?.aborted?'Cancelled.':'target changed');}
      guard(n%CHECK_EVERY===0);
      // A key that failed may still be down (or arrive late): released, limited too.
      try{await key(sym,1);}catch(error){await key(sym,0).catch(()=>{});throw stop(`desktop input ${error.message}`);}
      try{await key(sym,0);}catch(error){n++;throw stop(`desktop input ${error.message}`);}
    }
    // Every character is out: Shift goes up and the input method catches up whatever Cancel says.
    if(shift){try{await key(SHIFT,0);}catch(error){throw stop(`desktop input ${error.message}`);}shift=false;await new Promise(resolve=>setTimeout(resolve,SHIFT_WAIT));}
    // Shift never stays down, whatever stopped the typing: the release is tried twice, and a Shift that may still be
    // down is the error the user gets. After Cancel the caller reports only the cancel, so it goes out as a warning too.
    }finally{if(shift)await key(SHIFT,0).catch(()=>key(SHIFT,0)).catch(()=>{const stuck='NutType could not release Shift. Press and release Shift yourself.';if(signal?.aborted)this.emit('warning',stuck);throw new Error(`${stuck} Transcript saved.`);});}
    // Once more after the last key (KWin's answer first, so it has applied the keys): focus that moved or a key
    // pressed during the last characters is reported, not hidden. Cancel now changes nothing (every key is out).
    try{await this.target(context,blocked,signal,cancelled,LIMIT);}catch{if(!signal?.aborted)throw stop('target changed');}
    if(im==='ibus')return;
    if(pressed(true)&&!signal?.aborted)throw stop(COMBINED);
    const end=await this.inputMethod().catch(()=>'unknown');
    if(end&&end!==im&&!signal?.aborted)throw stop(end==='unknown'?'KWin did not say whether an input method came on, so the last characters may be wrong,':CAME_ON);
  }
  async bind(bindings){if(this.keys){this.keys.bind(bindings);return true;}throw new Error(holds(bindings)?ACCESS:'Restart NutType after changing Linux portal shortcuts.');}
  async close(){
    this.keys?.close();
    for(const session of [this.shortcutSession,this.remoteSession].filter(Boolean))await this.closeSession(session);
    this.bus.disconnect();
  }
}
