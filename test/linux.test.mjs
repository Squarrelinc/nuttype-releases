import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LinuxDesktop, keysym, typable, capsLock, klipperBoard, stickyKeys, ibusSet } from '../src/platform/linux.mjs';
import { kwinDock } from '../src/platform/kwin.mjs';
import { KeyMonitor, EVENT_SIZE } from '../src/platform/keyboard.mjs';
import { fakeWindow, queryBus } from './kwin-fakes.mjs';
import { fakeKlipper } from './klipper-fakes.mjs';
test('portal session requests supply both tokens and subscribe before method call',async()=>{
  const response=new EventEmitter();let options;
  const bus={name:':1.42',getProxyObject:async()=>({getInterface:()=>response})};
  const iface={CreateSession:async value=>{options=value;assert.equal(response.listenerCount('Response'),1);response.emit('Response',0,{session_handle:{value:'/session/test'}});}};
  const result=await LinuxDesktop.prototype.request.call({bus},iface,'CreateSession');
  assert.match(options.handle_token.value,/^nuttype_[a-f0-9]+$/);assert.match(options.session_handle_token.value,/^nuttype_[a-f0-9]+_session$/);assert.equal(result.session_handle.value,'/session/test');
});

// KDE settings read by typing (Sticky Keys): a folder of their own, whatever desktop runs the tests.
const CONFIG=fs.mkdtempSync(path.join(os.tmpdir(),'nuttype-config-'));test.after(()=>fs.rmSync(CONFIG,{recursive:true,force:true}));
process.env.XDG_CONFIG_HOME=path.join(CONFIG,'user');process.env.XDG_CONFIG_DIRS=path.join(CONFIG,'system');
// A LinuxDesktop without a session bus: portal calls go to the fakes given. KWin answers its version (kwin).
function desktopWith(fields,kwin='6.8.3'){
  const desktop=Object.assign(Object.create(LinuxDesktop.prototype),{closed:[]},fields);
  desktop.signals=new EventEmitter();desktop.versionAsks=0;
  desktop.bus={getProxyObject:async(_name,handle)=>({getInterface:()=>({Close:async()=>{desktop.closed.push(handle);},on:(name,listener)=>desktop.signals.on(`${handle} ${name}`,listener)})}),
    call:async message=>{
      // An input method (desktop.im: true, 'fail' when KWin does not answer) and the layout in use (desktop.layout).
      // desktop.im 'field': a text field has focus (active) but KWin has no input method set (not available).
      if(message.path==='/VirtualKeyboard'){assert.deepEqual([message.member,...message.body.slice(0,1)],['Get','org.kde.kwin.VirtualKeyboard']);if(desktop.im==='fail')throw new Error('no answer');
        return {body:[{value:message.body[1]==='available'?!!desktop.im&&desktop.im!=='field':message.body[1]==='active'&&!!desktop.im}]};}
      if(message.path==='/Layouts')return {body:[message.member==='getLayout'?1:[['de','','German'],desktop.layout??['us','','English (US)']]]};
      assert.equal(message.member,'supportInformation');desktop.versionAsks++;if(!kwin)throw new Error('no answer');return {body:[`Version\n=======\nKWin version: ${kwin}\nQt Version: 6.10.1\n`]};}};
  return desktop;
}
const EDITOR={id:'{0b3e6c1a-1111-4222-8333-444455556666}',pid:5,app:'org.example.Editor',title:'notes.txt'};
const CHAT={id:'{0b3e6c1a-1111-4222-8333-777777777777}',pid:6,app:'org.example.Chat',title:'chat'};
// A keyboard the real KeyMonitor reads: a fake evdev node (sysfs capabilities and an event file). press(code,value)
// queues a key event, read at the monitor's next read; KWin's fake input never shows there, as on a real desktop.
const KEYS=fs.mkdtempSync(path.join(os.tmpdir(),'nuttype-typing-keys-'));test.after(()=>fs.rmSync(KEYS,{recursive:true,force:true}));
const CTRL=29,ALT=56,ALTGR=100,SHIFT=42,SUPER=125,RSUPER=126,ESC=1;
let keyboards=0;
// quiet: ms before a keyboard just opened, or one that lost events, counts as known (0: at once). node(name,readable)
// adds another keyboard (a later monitor.scan() finds it); raw(type,code,value,name) queues any event.
function keyboard(emit=()=>{},bindings={},quiet=0){
  const root=path.join(KEYS,`k${keyboards++}`),sys=path.join(root,'sys'),dev=path.join(root,'dev');
  const node=(name,readable=true,mask='2000000000000000 200100060000002\n')=>{fs.mkdirSync(path.join(sys,name,'device/capabilities'),{recursive:true});fs.writeFileSync(path.join(sys,name,'device/capabilities/key'),mask); // default: Escape, Control, A, Z, Space, Super
    if(readable)fs.writeFileSync(path.join(dev,name),'');};
  fs.mkdirSync(dev,{recursive:true});node('event0');
  const monitor=new KeyMonitor(emit,{dev,sys,quiet});assert.equal(monitor.start(bindings),true);clearInterval(monitor.timer);
  const raw=(type,code,value,name='event0')=>{const b=Buffer.alloc(EVENT_SIZE);b.writeUInt16LE(type,EVENT_SIZE-8);b.writeUInt16LE(code,EVENT_SIZE-6);b.writeInt32LE(value,EVENT_SIZE-4);fs.appendFileSync(path.join(dev,name),b);};
  const press=(code,value=1,name)=>raw(1,code,value,name);
  // Unplugged: the node goes away, and the monitor's next read of it fails.
  const unplug=(name='event0')=>{fs.rmSync(path.join(sys,name),{recursive:true});fs.rmSync(path.join(dev,name));monitor.drop(name);};
  return {monitor,press,raw,node,unplug};
}
// KDE typing fake: activeWindow asks "KWin" (here: the variable) each time and counts the asks; sent records every
// [keysym, down] through the portal; onKey may move focus, abort or press a key (press). keyboard false: none readable.
// No session bus and no keycode method: any clipboard call or Ctrl+V would throw.
function typist(state,{onKey=()=>{},caps=false,keyboard:readable=true,emit,bindings,quiet,kwin,inputMethod}={}){
  const sent=[],{monitor,press,raw,node,unplug}=readable?keyboard(emit,bindings,quiet):{};state.queries=0;
  const desktop=desktopWith({activeWindow:async()=>{state.queries++;if(state.fail)throw new Error('KWin did not answer.');return state.active;},remoteSession:'/session/1',
    ...inputMethod&&{inputMethod},usesIBus:()=>false,keys:monitor,caps:()=>caps,remote:{NotifyKeyboardKeysym:async(_s,_o,sym,down)=>{sent.push([sym,down]);onKey(sym,down,sent,press);}}},kwin);
  return {desktop,sent,press,raw,node,unplug,monitor};
}
// The text the keysyms type: one character per key-down.
const typedOf=sent=>sent.filter(([,down])=>down).map(([sym])=>String.fromCodePoint(sym>=0x01000000?sym-0x01000000:sym)).join('');
const downs=sent=>sent.filter(([,down])=>down).length;

test('keysyms: printable ASCII and Latin-1 as themselves, every other code point as its Unicode keysym; control runs become one space',()=>{
  for(const [c,sym] of [[' ',0x20],['A',0x41],['~',0x7e],['\u00a0',0xa0],['é',0xe9],['ÿ',0xff],['Ā',0x1000100],['€',0x10020ac],['—',0x1002014],['你',0x1004f60],['\uffff',0x100ffff]])
    assert.equal(keysym(c.codePointAt(0)),sym,c);
  assert.equal(typable('one\ntwo\r\n\tthree\u0000four\u007f\u0085five'),'one two three four five');
  assert.equal(typable('plain text'),'plain text');
});

test('KDE: context names the window KWin reports now',async()=>{
  const state={active:EDITOR},{desktop}=typist(state);
  assert.deepEqual(await desktop.context(),{app:'org.example.Editor',title:'notes.txt',window:EDITOR.id,nativeContext:true});
  state.active={id:'',pid:0,app:'',title:''};assert.equal((await desktop.context()).window,'0');
  // KWin does not answer (gone, replaced, bus lost): context unverified.
  state.fail=true;assert.equal((await desktop.context()).nativeContext,false);
  assert.equal(desktop.types,true);assert.equal(desktopWith({}).types,false,'without KWin: Ctrl+V and Electron\'s clipboard, as before');
});

test('KDE typing: each character goes out as its keysym, down then up, after one check; line breaks and tabs as spaces; no Ctrl, no V, no clipboard',async()=>{
  const state={active:EDITOR},{desktop,sent}=typist(state);
  await desktop.type('Hi, café 你好\n\tok',{window:EDITOR.id});
  assert.equal(typedOf(sent),'Hi, café 你好 ok');
  assert.deepEqual(sent.slice(0,4),[[0x48,1],[0x48,0],[0x69,1],[0x69,0]]);
  assert.deepEqual(sent.slice(18,22),[[0x1004f60,1],[0x1004f60,0],[0x100597d,1],[0x100597d,0]]);
  assert.ok(sent.every(([sym],i)=>i%2===0||sent[i-1][0]===sym),'every down has its up next');
  assert.ok(!sent.some(([sym])=>sym===0xff0d||sym===0xff09),'no Return, no Tab');
  assert.equal(state.queries,2,'before the first key and after the last');
});

test('KDE typing: refused before the first key for characters beyond U+FFFF, non-ASCII in an XWayland window, a changed, silent or sensitive target, or no grant',async()=>{
  const X11={...EDITOR,x11:true},blocked=w=>/password/i.test(`${w.app} ${w.title}`);
  for(const [text,state,reason,extra={}] of [
    ['thumbs 👍 up',{active:EDITOR},/^Error: NutType cannot type emoji or other characters beyond U\+FFFF on KDE\. Transcript saved; use Copy\.$/],
    ['math 𝔸',{active:EDITOR},/beyond U\+FFFF/],
    ['café',{active:X11},/^Error: This app runs under XWayland, which takes plain ASCII typing only\. Transcript saved; use Copy\.$/],
    ['line\u00a0space',{active:X11},/XWayland/],
    ['hello',{active:CHAT},/^Error: Target changed\. Transcript saved\.$/],
    ['hello',{active:EDITOR,fail:true},/^Error: Cannot confirm the target window: KWin did not answer\. Transcript saved\.$/],
    ['hello',{active:{...EDITOR,title:'Password manager'}},/sensitive/],
    ['hello',{active:EDITOR},/^Error: Enable desktop input permission/,{remoteSession:undefined}],
  ]){
    const {desktop,sent}=typist(state);Object.assign(desktop,extra);
    await assert.rejects(desktop.type(text,{window:EDITOR.id},blocked),reason,text);
    assert.deepEqual(sent,[],text);
  }
  // Plain ASCII, line breaks included, still types into an XWayland window.
  const {desktop,sent}=typist({active:X11});await desktop.type('Plain ASCII!\nok',{window:EDITOR.id});assert.equal(typedOf(sent),'Plain ASCII! ok');
});

test('KDE typing: the target is checked again every 20 characters; a change, a silent KWin or a sensitive title stops typing there',async()=>{
  const text='abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWX'; // 50
  let state={active:EDITOR},{desktop,sent}=typist(state);
  await desktop.type(text,{window:EDITOR.id});assert.equal(typedOf(sent),text);assert.equal(state.queries,4,'before characters 1, 21 and 41, and after the last');
  // Focus moving during the last characters: all typed, and reported.
  state={active:EDITOR};({desktop,sent}=typist(state,{onKey:(_sym,down,all)=>{if(down&&downs(all)===45)state.active=CHAT;}}));
  await assert.rejects(desktop.type(text,{window:EDITOR.id}),/^Error: Stopped: target changed after 50 characters\. Transcript saved\.$/);
  for(const change of [s=>{s.active=CHAT;},s=>{s.fail=true;},s=>{s.active={...EDITOR,title:'Password manager'};}]){
    state={active:EDITOR};({desktop,sent}=typist(state,{onKey:(_sym,down,all)=>{if(down&&downs(all)===25)change(state);}}));
    await assert.rejects(desktop.type(text,{window:EDITOR.id},w=>/password/i.test(w.title)),/^Error: Stopped: target changed after 40 characters\. Transcript saved\.$/);
    assert.equal(typedOf(sent),text.slice(0,40));assert.deepEqual(sent.at(-1),[0x4e,0],'the last character (N) is released');
  }
});

test('KDE typing: Cancel stops at once, mid-text or during a check that never answers; the character down is released',async()=>{
  const text='abcdefghijklmnopqrstuvwxyz',abort=new AbortController();
  let {desktop,sent}=typist({active:EDITOR},{onKey:(_sym,down,all)=>{if(down&&downs(all)===7)abort.abort();}});
  await assert.rejects(desktop.type(text,{window:EDITOR.id},()=>false,abort.signal),/^Error: Cancelled\.$/);
  assert.equal(typedOf(sent),'abcdefg');assert.deepEqual(sent.at(-1),[0x67,0]);
  // The check before character 21 never answers: Cancel ends it within moments, nothing more goes out.
  const stall=new AbortController(),state={active:EDITOR};({desktop,sent}=typist(state));
  const answer=desktop.activeWindow;desktop.activeWindow=async()=>{if(state.queries===1){state.queries++;setTimeout(()=>stall.abort(),30);return new Promise(()=>{});}return answer();};
  const start=performance.now();
  await assert.rejects(desktop.type(text,{window:EDITOR.id},()=>false,stall.signal),/^Error: Cancelled\.$/);
  assert.ok(performance.now()-start<500,`${Math.round(performance.now()-start)} ms`);assert.equal(typedOf(sent),text.slice(0,20));
});

const HELD=/^Error: A key is held, or NutType cannot tell yet, so typing could run shortcuts\. Transcript saved; use Copy\.$/;
const UNKNOWN=/^Error: NutType cannot read every keyboard or device with a Ctrl, Alt, Shift or Super key( \([a-z0-9, ]+\))?, so typing could run shortcuts\. Transcript saved; use Copy\.$/;
const CAPS=58,MENU=127,KEY_A=30;
test('KDE typing: waits for held keys to go up (at most 2 s), any key, since any may act as a modifier (Caps Lock as Ctrl); refused when the keyboard cannot be read',async()=>{
  // Control+Super still held from hold-to-talk: typing starts once both are up.
  let {desktop,sent,press}=typist({active:EDITOR});press(CTRL);press(SUPER);
  setTimeout(()=>{press(SUPER,0);press(CTRL,0);},150);let start=performance.now();
  await desktop.type('hello',{window:EDITOR.id});
  assert.ok(performance.now()-start>=140,`${Math.round(performance.now()-start)} ms`);assert.equal(typedOf(sent),'hello');
  // Never released: refused after about 2 s, no keys. Caps Lock (Ctrl under ctrl:nocaps) and a letter count too.
  for(const code of [CAPS,KEY_A,CTRL]){
    ({desktop,sent,press}=typist({active:EDITOR}));press(code);start=performance.now();
    await assert.rejects(desktop.type('hello',{window:EDITOR.id}),HELD,String(code));
    const took=performance.now()-start;assert.ok(took>=1900&&took<3000,`${Math.round(took)} ms`);assert.deepEqual(sent,[]);
  }
  // No readable keyboard (no udev rule): a held Ctrl would be unseen, so no typing at all.
  ({desktop,sent}=typist({active:EDITOR},{keyboard:false}));
  await assert.rejects(desktop.type('hello',{window:EDITOR.id}),UNKNOWN);assert.deepEqual(sent,[]);
});

test('KDE typing: a key pressed while it waits refuses; a keyboard that lost events or was just connected waits until quiet, and refuses while a key repeats; an unreadable keyboard refuses',async()=>{
  // Ctrl held from the shortcut; while NutType waits, A is tapped (Ctrl+A reached the app): refused, no keys.
  let {desktop,sent,press,raw,node,monitor}=typist({active:EDITOR});press(CTRL);
  setTimeout(()=>{press(KEY_A);press(KEY_A,0);press(CTRL,0);},100);
  await assert.rejects(desktop.type('hello',{window:EDITOR.id}),/^Error: A key was pressed before typing began, so typing could run shortcuts\. Transcript saved; use Copy\.$/);
  assert.deepEqual(sent,[]);
  // Ctrl held, then the keyboard lost events (SYN_DROPPED): Ctrl's auto-repeat still shows it, so refused after 2 s.
  ({desktop,sent,press,raw}=typist({active:EDITOR},{quiet:150}));await new Promise(resolve=>setTimeout(resolve,200));
  press(CTRL);monitor=desktop.keys;monitor.keyState();raw(0,3,0);
  const repeat=setInterval(()=>press(CTRL,2),33);
  let start=performance.now();
  try{await assert.rejects(desktop.type('hello',{window:EDITOR.id}),HELD);}finally{clearInterval(repeat);}
  assert.ok(performance.now()-start>=1900,`${Math.round(performance.now()-start)} ms`);assert.deepEqual(sent,[]);
  // Lost events and then quiet (nothing held): typing waits out the quiet time, then types.
  ({desktop,sent,raw}=typist({active:EDITOR},{quiet:300}));await new Promise(resolve=>setTimeout(resolve,350));
  raw(0,3,0);start=performance.now();await desktop.type('ok',{window:EDITOR.id});
  assert.ok(performance.now()-start>=280,`${Math.round(performance.now()-start)} ms`);assert.equal(typedOf(sent),'ok');
  // A keyboard connected later (found by the 2 s rescan): its keys are unknown until it stays quiet.
  ({desktop,sent,node,monitor}=typist({active:EDITOR},{quiet:300}));await new Promise(resolve=>setTimeout(resolve,350));
  node('event1');monitor.scan();start=performance.now();await desktop.type('ok',{window:EDITOR.id});
  assert.ok(performance.now()-start>=280,`${Math.round(performance.now()-start)} ms`);assert.equal(typedOf(sent),'ok');
  // A second keyboard NutType may not read: one readable keyboard does not speak for it.
  ({desktop,sent,node,monitor}=typist({active:EDITOR}));node('event2',false);monitor.scan();
  await assert.rejects(desktop.type('hello',{window:EDITOR.id}),UNKNOWN);assert.deepEqual(sent,[]);
});

test('KDE typing: a keyboard connected before or during typing is seen by the next read, no rescan needed; a pedal with only modifier keys counts too',async()=>{
  const COMBINED=n=>new RegExp(`^Error: Stopped: a key you pressed may have combined with the typed text after ${n} characters\\. Transcript saved\\.$`);
  const PEDAL='2000000000000000 100040020000000\n'; // Control, Shift, Alt, Super only
  // Connected mid-text (it may hold Ctrl, unseen): unknown, so typing stops before the next character.
  let {desktop,sent,node}=typist({active:EDITOR},{quiet:300,onKey:(_sym,down,all)=>{if(!down&&downs(all)===2)node('event1');}});
  await new Promise(resolve=>setTimeout(resolve,350));
  await assert.rejects(desktop.type('vvvvv',{window:EDITOR.id}),COMBINED(2));assert.equal(typedOf(sent),'vv');
  // Connected after start, before typing: typing waits out its quiet time.
  ({desktop,sent,node}=typist({active:EDITOR},{quiet:300}));await new Promise(resolve=>setTimeout(resolve,350));
  node('event1');let start=performance.now();await desktop.type('ok',{window:EDITOR.id});
  assert.ok(performance.now()-start>=280,`${Math.round(performance.now()-start)} ms`);assert.equal(typedOf(sent),'ok');
  // A foot pedal's Ctrl, pressed mid-text: stopped.
  let press;({desktop,sent,node,press}=typist({active:EDITOR},{onKey:(_sym,down,all,keys)=>{if(!down&&downs(all)===3)keys(CTRL,1,'event4');}}));
  node('event4',true,PEDAL);
  await assert.rejects(desktop.type('vvvvv',{window:EDITOR.id}),COMBINED(3));assert.equal(typedOf(sent),'vvv');
  // A pedal NutType may not read: refused.
  ({desktop,sent,node}=typist({active:EDITOR}));node('event4',false,PEDAL);
  await assert.rejects(desktop.type('hello',{window:EDITOR.id}),/^Error: NutType cannot read every keyboard or device with a Ctrl, Alt, Shift or Super key \(event4\), so typing/);assert.deepEqual(sent,[]);
});

test('KDE typing: a device remapped to gain a modifier key after start is read again before typing and every 20 characters',async()=>{
  const COMBINED=n=>new RegExp(`^Error: Stopped: a key you pressed may have combined with the typed text after ${n} characters\\. Transcript saved\\.$`);
  const VOLUME='e000000000000 0\n',PEDAL='2000000000000000 100040020000000\n';
  // Remapped before typing (EVIOCSKEYCODE, udev hwdb: same node, new capabilities): opened at the first read.
  let {desktop,sent,node,press}=typist({active:EDITOR},{onKey:(_sym,down,all,keys)=>{if(!down&&downs(all)===3)keys(CTRL,1,'event7');}});
  node('event7',true,VOLUME);desktop.keyState();node('event7',true,PEDAL);
  await assert.rejects(desktop.type('vvvvv',{window:EDITOR.id}),COMBINED(3));assert.equal(typedOf(sent),'vvv');
  // Remapped mid-text: opened at the next check (character 21), then its Ctrl stops typing.
  const text='v'.repeat(30);
  ({desktop,sent,node}=typist({active:EDITOR},{onKey:(_sym,down,all,keys)=>{if(!down&&downs(all)===3)node('event7',true,PEDAL);if(!down&&downs(all)===24)keys(CTRL,1,'event7');}}));
  node('event7',true,VOLUME);desktop.keyState();
  await assert.rejects(desktop.type(text,{window:EDITOR.id}),COMBINED(24));assert.equal(typedOf(sent),'v'.repeat(24));
});

test('KDE typing: refused while KDE Sticky Keys is on (read every run, as KConfig reads kaccessrc); never changed',async()=>{
  const user=path.join(CONFIG,'user'),system=path.join(CONFIG,'system'),write=(dir,text)=>{fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'kaccessrc'),text);};
  try{
    write(user,'[Keyboard]\nStickyKeys=true\nStickyKeysLatch=true\n');
    let {desktop,sent}=typist({active:EDITOR});
    await assert.rejects(desktop.type('vvv',{window:EDITOR.id}),/^Error: Sticky Keys is on: transcript saved, use Copy\.$/);assert.deepEqual(sent,[]);
    assert.equal(fs.readFileSync(path.join(user,'kaccessrc'),'utf8'),'[Keyboard]\nStickyKeys=true\nStickyKeysLatch=true\n','setting untouched');
    write(user,'[Keyboard]\nStickyKeys=false\n');await desktop.type('vvv',{window:EDITOR.id});assert.equal(typedOf(sent),'vvv','turned off: the next run types');
  }finally{fs.rmSync(user,{recursive:true,force:true});fs.rmSync(system,{recursive:true,force:true});}
  // KConfig's reading: no file or entry is off (KDE's default); the user's file over the system one; [$i] is final.
  // Relative to the working folder: a drive letter's ':' (C:\…) would split XDG_CONFIG_DIRS on Windows.
  const env=(u,sys)=>{const root=fs.mkdtempSync('.nuttype-kaccess-');if(u!==undefined)write(path.join(root,'u'),u);if(sys!==undefined)write(path.join(root,'s'),sys);
    try{return stickyKeys({XDG_CONFIG_HOME:path.join(root,'u'),XDG_CONFIG_DIRS:path.join(root,'s')});}finally{fs.rmSync(root,{recursive:true,force:true});}};
  assert.equal(env(),false);assert.equal(env('[General]\nStickyKeys=true\n'),false,'another group');
  // Fails safe: any value but empty or a clear false is on.
  for(const v of ['true','on','yes','1','True','2','enabled','$HOME'])assert.equal(env(`[Keyboard]\nStickyKeys=${v}\n`),true,v);
  for(const v of ['false','0','off','','no','No','OFF'])assert.equal(env(`[Keyboard]\nStickyKeys=${v}\n`),false,v);
  assert.equal(env(undefined,'[Keyboard]\nStickyKeys=true\n'),true,'system default');
  assert.equal(env('[Keyboard]\nStickyKeys=false\n','[Keyboard]\nStickyKeys=true\n'),false,'user over system');
  assert.equal(env('[Keyboard]\nStickyKeys=false\n','[Keyboard]\nStickyKeys[$i]=true\n'),true,'immutable system entry');
  assert.equal(env('[Keyboard]\nStickyKeys=false\n','[Keyboard][$i]\nStickyKeys=true\n'),true,'immutable system group');
  assert.equal(env('[Keyboard]\r\nStickyKeys = true\r\n'),true,'CRLF, spaces');
  // Any [$…] option on the key counts ($e: shell expansion), and one with i is final; any other [ line ends the group.
  assert.equal(env('[Keyboard]\nStickyKeys[$e]=true\n'),true,'[$e]');
  assert.equal(env('[Keyboard]\nStickyKeys=false\n','[Keyboard]\nStickyKeys[$ie]=true\n'),true,'[$ie] final');
  assert.equal(env('[Keyboard]\nStickyKeys=true\n[Keyboard][Other]\nStickyKeys=false\n'),true,'nested group ends [Keyboard]');
  assert.equal(env('[Keyboard][Other]\nStickyKeys=true\n'),false,'nested group is not [Keyboard]');
  assert.equal(env('[Keyboard]\nStickyKeys=true\n[Keyboard] x\nStickyKeys=false\n'),true,'odd header ends it too');
});

test('KDE typing: KWin before 6.6.6 types wrong or missing characters (6.4: a US keymap, 6.5: the active layout only, 6.6.0 to 6.6.5: Caps Lock and layout cleared), so nothing is typed there; the version is asked once',async()=>{
  const OLD=/^Error: KDE Plasma 6\.6\.6 or later is needed for NutType to type \(older KWin types wrong or missing characters\)\. Transcript saved; use Copy\.$/;
  const UNREAD=/^Error: NutType cannot read the KDE Plasma version, so it cannot tell whether typing works here\. Transcript saved; use Copy\.$/;
  for(const [kwin,error] of [...['6.4.5','6.5.6','6.6.0','6.6.5','5.27.11'].map(v=>[v,OLD]),...['6.6','6.x.0',null].map(v=>[v,UNREAD])]){ // null: KWin does not answer
    const {desktop,sent}=typist({active:EDITOR},{kwin});
    for(const text of ['zeit','café 你好'])await assert.rejects(desktop.type(text,{window:EDITOR.id}),error,`${kwin}: ${text}`);
    assert.deepEqual(sent,[],String(kwin));
  }
  for(const kwin of ['6.6.6','6.7.0','6.10.0','7.0.0']){
    const {desktop,sent}=typist({active:EDITOR},{kwin});
    await desktop.type('zeit',{window:EDITOR.id});await desktop.type(' café 你好',{window:EDITOR.id});
    assert.equal(typedOf(sent),'zeit café 你好',kwin);assert.equal(desktop.versionAsks,1,'asked once');
  }
});

test('KDE typing: focus that moves while KWin is slow to give its version sends no key (every wait comes before the target check)',async()=>{
  const state={active:EDITOR},{desktop,sent}=typist(state),call=desktop.bus.call;
  let answer;desktop.bus.call=message=>message.member==='supportInformation'?new Promise(resolve=>{answer=()=>resolve(call(message));}):call(message);
  const typing=desktop.type('café',{window:EDITOR.id});
  await new Promise(resolve=>setTimeout(resolve,50));state.active=CHAT;answer();
  await assert.rejects(typing,/^Error: Target changed\. Transcript saved\.$/);assert.deepEqual(sent,[]);
});

test('KDE typing: a key pressed while KWin is slow to give its version refuses, even one already released (Ctrl+A selects the text typing would replace; Tab moves field)',async()=>{
  for(const codes of [[CTRL,KEY_A],[15]]){
    const {desktop,sent,press}=typist({active:EDITOR}),call=desktop.bus.call;
    let answer;desktop.bus.call=message=>new Promise(resolve=>{answer=()=>resolve(call(message));});
    const typing=desktop.type('café',{window:EDITOR.id});
    await new Promise(resolve=>setTimeout(resolve,50));for(const code of codes)press(code);for(const code of codes)press(code,0);answer();
    await assert.rejects(typing,/^Error: A key was pressed before typing began, so typing could run shortcuts\. Transcript saved; use Copy\.$/,String(codes));
    assert.deepEqual(sent,[]);
  }
});

test('KDE typing: any modifier press once typing began stops it, even one released before the next read, after the last key, or a lost keyboard; never retyped',async()=>{
  const COMBINED=n=>new RegExp(`^Error: Stopped: a key you pressed may have combined with the typed text after ${n} characters\\. Transcript saved\\.$`);
  let desktop,sent;
  // Pressed and released between two reads (a quick Ctrl tap): still seen, from the event queue.
  for(const code of [CTRL,ALT,ALTGR,SHIFT,SUPER,CAPS,MENU,KEY_A]){
    ({desktop,sent}=typist({active:EDITOR},{onKey:(_sym,down,all,press)=>{if(down&&downs(all)===5){press(code);press(code,0);}}}));
    await assert.rejects(desktop.type('hello world',{window:EDITOR.id}),COMBINED(5),String(code));assert.equal(typedOf(sent),'hello');
  }
  // During the last character: reported after it, not hidden.
  ({desktop,sent}=typist({active:EDITOR},{onKey:(_sym,down,all,press)=>{if(down&&downs(all)===5){press(CTRL);press(CTRL,0);}}}));
  await assert.rejects(desktop.type('hello',{window:EDITOR.id}),COMBINED(5));assert.equal(typedOf(sent),'hello');
  // Held from character 5 on.
  ({desktop,sent}=typist({active:EDITOR},{onKey:(_sym,down,all,press)=>{if(!down&&downs(all)===5)press(SHIFT);}}));
  await assert.rejects(desktop.type('hello world',{window:EDITOR.id}),COMBINED(5));assert.equal(typedOf(sent),'hello');
  // The keyboard unplugged mid-text: modifiers unknown from then on.
  let unplug;({desktop,sent,unplug}=typist({active:EDITOR},{onKey:(_sym,down,all)=>{if(!down&&downs(all)===3)unplug();}}));
  await assert.rejects(desktop.type('hello',{window:EDITOR.id}),COMBINED(3));assert.equal(typedOf(sent),'hel');
});

test('KDE typing: an Escape read by the modifier check (Cancel) sends no further key',async()=>{
  // The read before each key also runs shortcuts: Escape there aborts, and the key after it must not go out.
  const abort=new AbortController();
  const {desktop,sent}=typist({active:EDITOR},{bindings:{cancel:'Escape'},emit:(event,action)=>{if(event==='pressed'&&action==='cancel')abort.abort();},
    onKey:(_sym,down,all,press)=>{if(!down&&downs(all)===1)press(ESC);}});
  await assert.rejects(desktop.type('av',{window:EDITOR.id},()=>false,abort.signal),/^Error: Cancelled\.$/);
  assert.equal(typedOf(sent),'a');
});

// ibus: what NutType commits, in a fake that runs work as IBus does; onCommit may move focus, abort or press a key.
function ibusTypist(state,onCommit=()=>{}){
  const commits=[],t=typist(state,{inputMethod:async()=>state.im??'ibus'});
  t.desktop.ibus={insert:async work=>work(text=>{commits.push(text);onCommit(commits.length,t.press);},async()=>!state.switched),leave:async()=>{commits.push('left');}};
  return {...t,commits};
}
test('KDE typing with IBus on: IBus inserts the text, emoji included, in parts of 500 characters; no key goes out',async()=>{
  const state={active:EDITOR},{desktop,sent,commits}=ibusTypist(state),long='Don’t 你好 👍 '.repeat(100).trim();
  await desktop.type(`Hi,\n${long}`,{window:EDITOR.id});
  assert.equal(commits.join(''),`Hi, ${long}`);assert.deepEqual(commits.map(part=>[...part].length),[500,500,[...`Hi, ${long}`].length-1000]);
  assert.ok(commits.every(part=>Buffer.byteLength(part)<4000),'fits a Wayland message');
  assert.deepEqual(sent,[]);assert.equal(state.queries,5,'before the first key check, before each part and after the last');
  await desktop.leaveIBus();assert.equal(commits.at(-1),'left');assert.equal(desktop.ibus,undefined);
});

test('KDE typing with IBus on: a changed target, a key press or Cancel stops before the next part and says how far it got',async()=>{
  const text='a'.repeat(900),STOP=reason=>new RegExp(`^Error: Stopped: ${reason} after 500 characters\\. Transcript saved\\.$`);
  let run=ibusTypist({active:CHAT});await assert.rejects(run.desktop.type(text,{window:EDITOR.id}),/^Error: Target changed\. Transcript saved\.$/);assert.deepEqual(run.commits,[]);
  const state={active:EDITOR};run=ibusTypist(state,()=>{state.active=CHAT;});await assert.rejects(run.desktop.type(text,{window:EDITOR.id}),STOP('target changed'));assert.equal(run.commits.length,1);
  run=ibusTypist({active:EDITOR},(_n,press)=>{press(KEY_A);press(KEY_A,0);});await assert.rejects(run.desktop.type(text,{window:EDITOR.id}),STOP('a key was pressed'));assert.equal(run.commits.length,1);
  for(const [change,reason] of [[{im:''},'the text field lost focus'],[{switched:true},'the input source changed']]){
    const s={active:EDITOR};run=ibusTypist(s,()=>Object.assign(s,change));await assert.rejects(run.desktop.type(text,{window:EDITOR.id}),STOP(reason));assert.equal(run.commits.length,1);
  }
  run=ibusTypist({active:EDITOR},()=>{run.desktop.remoteSession=undefined;});await assert.rejects(run.desktop.type(text,{window:EDITOR.id}),STOP('desktop input permission is off'));assert.equal(run.commits.length,1);
  const last={active:EDITOR};run=ibusTypist(last,()=>{last.im='';});await assert.rejects(run.desktop.type('short',{window:EDITOR.id}),/^Error: The text field lost focus while NutType inserted text, so some may be missing\. Transcript saved\.$/);
  const abort=new AbortController();run=ibusTypist({active:EDITOR},()=>abort.abort());await assert.rejects(run.desktop.type(text,{window:EDITOR.id},()=>false,abort.signal),/^Error: Cancelled\.$/);assert.equal(run.commits.length,1);
});

test('KDE typing: an input method that comes on before the first key is used; one that comes on mid-text or at the end stops typing and says so',async()=>{
  // It comes on while NutType waits for a held key.
  let on='';const held=typist({active:EDITOR},{inputMethod:async()=>on}),commits=[];held.desktop.ibus={insert:async work=>work(text=>commits.push(text),async()=>true)};
  held.press(KEY_A);const wait=held.desktop.type('Hello',{window:EDITOR.id});setTimeout(()=>{on='ibus';held.press(KEY_A,0);},60);await wait;assert.deepEqual([commits,held.sent],[['Hello'],[]]);
  for(const [came,length,after,first=''] of [['ibus',50,20],['other',50,20],['ibus',5,5],['other',5,5],['ibus',5,5,'other']]){
    let asks=0;const {desktop,sent}=typist({active:EDITOR},{inputMethod:async()=>asks++?came:first});
    await assert.rejects(desktop.type('a'.repeat(length),{window:EDITOR.id}),new RegExp(`^Error: Stopped: an input method came on, so the last characters may be wrong, after ${after} characters\\. Transcript saved\\.$`));assert.equal(typedOf(sent).length,after);
  }
  let asks=0;const {desktop}=typist({active:EDITOR},{inputMethod:async()=>{if(asks++)throw new Error('no answer');return '';}});
  await assert.rejects(desktop.type('Hello',{window:EDITOR.id}),/^Error: Stopped: KWin did not say whether an input method came on, so the last characters may be wrong, after 5 characters\. Transcript saved\.$/);
});

test('input method: only while KWin has one running and on in a text field; IBus told apart by KDE settings',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'nuttype-kwinrc-')),user=path.join(root,'u'),system=path.join(root,'s');t.after(()=>fs.rmSync(root,{recursive:true,force:true}));fs.mkdirSync(user);fs.mkdirSync(system);
  const env={XDG_CONFIG_HOME:user,XDG_CONFIG_DIRS:system},write=(dir,value)=>fs.writeFileSync(path.join(dir,'kwinrc'),`[Wayland]\nInputMethod${value}\n[Xwayland]\nInputMethod=ibus\n`);
  assert.equal(ibusSet(env),false);
  write(system,'[$e]=/usr/share/applications/org.freedesktop.IBus.Panel.Wayland.Gtk3.desktop');assert.equal(ibusSet(env),true);
  write(user,'=/usr/share/applications/org.fcitx.Fcitx5.desktop');assert.equal(ibusSet(env),false);
  const desktop=desktopWith({usesIBus:()=>ibusSet(env)}),on={available:true,active:true};desktop.bus.call=async({member,body})=>{assert.equal(member,'Get');return {body:[{value:on[body[1]]}]};};
  assert.equal(await desktop.inputMethod(),'other');write(user,'=ibus.desktop');assert.equal(await desktop.inputMethod(),'ibus');
  for(const off of ['available','active']){on[off]=false;assert.equal(await desktop.inputMethod(),'',off);on[off]=true;}
});

test('KDE typing: Caps Lock on (LED) sends ASCII letters inverted, so they arrive as written; other characters unchanged',async()=>{
  const {desktop,sent}=typist({active:EDITOR},{caps:true});
  await desktop.type('Ab c1é Ü',{window:EDITOR.id});
  assert.equal(typedOf(sent),'aB C1é Ü');
});

// LED folders are named like input3::capslock, which Windows cannot create.
test('Caps Lock LED from sysfs: any keyboard\'s capslock LED on counts; other LEDs and a missing folder do not',{skip:process.platform==='win32'&&'sysfs LED names hold "::"'},t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nuttype-leds-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const led=(name,value)=>{fs.mkdirSync(path.join(dir,name),{recursive:true});fs.writeFileSync(path.join(dir,name,'brightness'),`${value}\n`);};
  led('input3::numlock',1);led('input3::capslock',0);assert.equal(capsLock(dir),false);
  led('input7::capslock',1);assert.equal(capsLock(dir),true);
  assert.equal(capsLock(path.join(dir,'missing')),false);
});

test('KDE typing: a key call that never answers stops within its limit; that key is released',async()=>{
  const {desktop,sent}=typist({active:EDITOR});
  desktop.remote={NotifyKeyboardKeysym:(_s,_o,sym,down)=>{sent.push([sym,down]);return down&&downs(sent)===3?new Promise(()=>{}):Promise.resolve();}};
  const start=performance.now();
  await assert.rejects(desktop.type('hello',{window:EDITOR.id}),/^Error: Stopped: desktop input did not answer after 2 characters\. Transcript saved\.$/);
  assert.ok(performance.now()-start<4500,`${Math.round(performance.now()-start)} ms`);
  assert.deepEqual(sent,[[0x68,1],[0x68,0],[0x65,1],[0x65,0],[0x6c,1],[0x6c,0]]);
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

// The real KWin query (src/platform/kwin.mjs) behind LinuxDesktop, on a fake KWin; sent records the window each key reached.
function kdeLive(t,options=()=>({})){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nuttype-linux-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const state={editor:fakeWindow(5,'notes.txt',800,600),chat:fakeWindow(6,'chat',800,600),term:fakeWindow(7,'terminal',800,600,{x11:true})};state.active=state.editor;
  const sent=[],given=options(state),bus=queryBus({active:()=>state.active,...given});
  const kwin=kwinDock({file:path.join(dir,'kwin-dock.js'),pid:9,bus,callLimit:5000});
  const desktop=desktopWith({activeWindow:kwin.query,remoteSession:'/session/1',keys:keyboard().monitor,caps:()=>false,remote:{NotifyKeyboardKeysym:async(_s,_o,sym,down)=>{
    sent.push([sym,down,state.active.caption]);given.onKey?.(sent);}}});
  return {state,desktop,sent};
}

test('KDE typing through the real KWin query: every key reaches the window checked; focus moving mid-text stops at the next check',async t=>{
  const text='The quick brown fox jumps over the lazy dog.';
  let {desktop,sent}=kdeLive(t);
  await desktop.type(text,await desktop.context());
  assert.equal(typedOf(sent),text);assert.ok(sent.every(([,,caption])=>caption==='notes.txt'));
  ({desktop,sent}=kdeLive(t,state=>({onKey:all=>{if(downs(all)===30)state.active=state.chat;}})));
  await assert.rejects(desktop.type(text,await desktop.context()),/Stopped: target changed after 40 characters/);
  assert.equal(downs(sent),40);
});

test('KDE typing through the real KWin query: an XWayland window takes ASCII only; KWin stalling mid-text stops within its limit',async t=>{
  let {state,desktop,sent}=kdeLive(t);state.active=state.term;
  const context=await desktop.context();
  await assert.rejects(desktop.type('naïve',context),/XWayland/);assert.deepEqual(sent,[]);
  await desktop.type('plain',context);assert.equal(typedOf(sent),'plain');
  let runs=0;({desktop,sent}=kdeLive(t,()=>({run:()=>++runs===3?'stall':undefined})));
  const start=performance.now();
  await assert.rejects(desktop.type('abcdefghijklmnopqrstuvwxyz',await desktop.context()),/Stopped: target changed after 20 characters/);
  assert.ok(performance.now()-start<3500,`${Math.round(performance.now()-start)} ms`);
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

// KDE Wayland: Copy goes to Klipper, on the session bus.
test('KDE Copy: the text set on Klipper; Klipper missing or silent refuses with a clear message, within the limit',async()=>{
  let klipper=fakeKlipper();await klipperBoard({call:klipper.call}).copy('copied words');
  assert.equal(klipper.contents,'copied words');assert.deepEqual(klipper.calls,[['setClipboardContents','copied words']]);
  klipper=fakeKlipper({missing:true});
  await assert.rejects(klipperBoard({call:klipper.call}).copy('x'),/^Error: NutType cannot copy to the KDE clipboard \(Klipper: The name org\.kde\.klipper was not provided.*\)\.$/);
  klipper=fakeKlipper({hang:true});const start=performance.now();
  await assert.rejects(klipperBoard({call:klipper.call}).copy('x'),/^Error: NutType cannot copy to the KDE clipboard \(Klipper: did not answer\)\.$/);
  assert.ok(performance.now()-start<2600,`${Math.round(performance.now()-start)} ms`);
});

// Council round 10.
test('the portal closes the input session (permission revoked): the grant is forgotten, a newer grant is kept',async t=>{
  const p=portal(t);await p.desktop.enableInput();assert.equal(p.desktop.remoteSession,'/session/1');
  p.desktop.signals.emit('/session/1 Closed',{});
  assert.equal(p.desktop.remoteSession,undefined);assert.throws(()=>p.desktop.inputReady(),/Enable desktop input permission/);
  await p.desktop.enableInput();await p.desktop.enableInput();assert.equal(p.desktop.remoteSession,'/session/3');
  p.desktop.signals.emit('/session/2 Closed',{});assert.equal(p.desktop.remoteSession,'/session/3');
});

test('Off KDE (no KWin): Ctrl+V through the portal; a key call that never answers fails within its limit; V and Ctrl are released',async()=>{
  for(const stuck of [[29,1],[47,1]]){
    const calls=[],desktop=desktopWith({remoteSession:'/session/1',remote:{NotifyKeyboardKeycode:(_s,_o,code,down)=>{calls.push([code,down]);return code===stuck[0]&&down===stuck[1]?new Promise(()=>{}):Promise.resolve();}}});
    let sent=false;const start=performance.now();
    await assert.rejects(desktop.paste({window:'wayland-focus'},()=>false,undefined,()=>{sent=true;}),/^Error: Desktop input: did not answer\. Transcript saved\.$/);
    assert.ok(performance.now()-start<4500,`${Math.round(performance.now()-start)} ms`);
    assert.equal(sent,stuck[0]===47,'a V-down that timed out may still arrive: the restore waits');
    assert.deepEqual(calls,stuck[0]===29?[[29,1],[29,0]]:[[29,1],[47,1],[47,0],[29,0]]);
  }
  const calls=[],desktop=desktopWith({remoteSession:'/session/1',remote:{NotifyKeyboardKeycode:async(_s,_o,code,down)=>{calls.push([code,down]);}}});
  await desktop.paste({window:'wayland-focus'});assert.deepEqual(calls,[[29,1],[47,1],[47,0],[29,0]]);
});

test('KDE typing through an input method: Shift is a key of its own around each run of shifted characters, and never stays down',async()=>{
  const SHIFT_KEY=0xffe1,text='In our BIO, is it REALLY ok? Yes: step-by-step!',plain=sent=>sent.filter(([sym])=>sym!==SHIFT_KEY);
  // Each key-down with the Shift state it goes out under.
  const shifted=sent=>{let on=false;const out=[];for(const [sym,down] of sent){if(sym===SHIFT_KEY)on=!!down;else if(down)out.push([String.fromCodePoint(sym),on]);}return out;};
  let {desktop,sent}=typist({active:EDITOR});desktop.im=true;
  await desktop.type(text,{window:EDITOR.id});
  assert.equal(typedOf(plain(sent)),text);
  assert.deepEqual(shifted(sent),[...text].map(c=>[c,/[A-Z?:!]/.test(c)]));
  // One Shift press for "BIO"; two for "REALLY", which the check at 20 characters splits (Shift is up for every check).
  assert.equal(sent.filter(([sym,down])=>sym===SHIFT_KEY&&down).length,8);assert.deepEqual(sent.at(-1),[SHIFT_KEY,0]);
  // No input method: no Shift key at all (KWin shifts each key itself).
  ({desktop,sent}=typist({active:EDITOR}));await desktop.type(text,{window:EDITOR.id});assert.deepEqual(plain(sent),sent);assert.equal(typedOf(sent),text);
  // Caps Lock on: the inverted letter decides ("i" for "I" needs no Shift, "N" for "n" does).
  ({desktop,sent}=typist({active:EDITOR},{caps:true}));desktop.im=true;await desktop.type('In?',{window:EDITOR.id});
  assert.deepEqual(shifted(sent),[['i',false],['N',true],['?',true]]);
  // Typing stops while Shift is down (focus moves): Shift goes up.
  const state={active:EDITOR};({desktop,sent}=typist(state,{onKey:(sym,down,all)=>{if(down&&sym!==SHIFT_KEY&&downs(plain(all))===25)state.active=CHAT;}}));desktop.im=true;
  await assert.rejects(desktop.type('A'.repeat(60),{window:EDITOR.id}),/Stopped: target changed after 40 characters/);
  assert.equal(sent.filter(([sym])=>sym===SHIFT_KEY).length%2,0);assert.deepEqual(sent.at(-1),[SHIFT_KEY,0]);
  // Another layout, also a US variant (KWin's second field is the user's label, not the variant): refused before the first key.
  for(const layout of [['us','','English (US, intl., with dead keys)'],['us','','English (Dvorak)'],['de','','German']]){
    ({desktop,sent}=typist({active:EDITOR}));desktop.im=true;desktop.layout=layout;
    await assert.rejects(desktop.type(text,{window:EDITOR.id}),/layout is not English \(US\).*use Copy/);assert.equal(sent.length,0);
  }
  // Plain US under the user's own label, or with no short name: typed.
  for(const layout of [['us','US','English (US)'],['','','English (US)']]){
    ({desktop,sent}=typist({active:EDITOR}));desktop.im=true;desktop.layout=layout;await desktop.type('Ok',{window:EDITOR.id});assert.equal(typedOf(plain(sent)),'Ok');
  }
  // Characters outside the layout never arrive through an input method: refused before the first key. Without one: typed.
  ({desktop,sent}=typist({active:EDITOR}));desktop.im=true;
  await assert.rejects(desktop.type('Café — ok',{window:EDITOR.id}),/input method is active.*plain ASCII only.*use Copy/);assert.equal(sent.length,0);
  ({desktop,sent}=typist({active:EDITOR}));await desktop.type('Café — ok',{window:EDITOR.id});assert.equal(typedOf(sent),'Café — ok');
  // KWin silent: refused too.
  ({desktop,sent}=typist({active:EDITOR}));desktop.im='fail';
  await assert.rejects(desktop.type(text,{window:EDITOR.id}),/cannot tell whether an input method is active.*use Copy/);assert.equal(sent.length,0);
});

test('KDE typing through an input method: the keys and the target are checked again after every Shift wait',async()=>{
  const SHIFT_KEY=0xffe1,plain=sent=>sent.filter(([sym])=>sym!==SHIFT_KEY);
  // Ctrl goes down while typing waits after Shift: the capital never goes out, and Shift goes up.
  let {desktop,sent}=typist({active:EDITOR},{onKey:(sym,down,_all,press)=>{if(sym===SHIFT_KEY&&down)press(CTRL);}});desktop.im=true;
  await assert.rejects(desktop.type('Av',{window:EDITOR.id}),/Stopped: a key you pressed may have combined with the typed text after 0 characters/);
  assert.deepEqual(sent,[[SHIFT_KEY,1],[SHIFT_KEY,0]]);
  // Focus moves during that wait: nothing reaches the other window.
  const state={active:EDITOR};({desktop,sent}=typist(state,{onKey:(sym,down)=>{if(sym===SHIFT_KEY&&down)state.active=CHAT;}}));desktop.im=true;
  await assert.rejects(desktop.type('Av',{window:EDITOR.id}),/Stopped: target changed after 0 characters/);assert.deepEqual(plain(sent),[]);assert.deepEqual(sent.at(-1),[SHIFT_KEY,0]);
  // Focus moves while Shift goes up (after "A"): "v" stays unsent.
  ({desktop,sent}=typist(state,{onKey:(sym,down)=>{if(sym===SHIFT_KEY&&!down)state.active=CHAT;}}));state.active=EDITOR;desktop.im=true;
  await assert.rejects(desktop.type('Av',{window:EDITOR.id}),/Stopped: target changed after 1 characters/);assert.equal(typedOf(plain(sent)),'A');
  // A Shift release that fails is sent again at the end.
  state.active=EDITOR;({desktop,sent}=typist(state));desktop.im=true;let fail=true;
  desktop.remote={NotifyKeyboardKeysym:async(_s,_o,sym,down)=>{sent.push([sym,down]);if(sym===SHIFT_KEY&&!down&&fail){fail=false;throw new Error('refused');}}};
  await assert.rejects(desktop.type('Av',{window:EDITOR.id}),/Stopped: desktop input refused after 1 characters/);
  assert.deepEqual(sent.slice(-2),[[SHIFT_KEY,0],[SHIFT_KEY,0]]);
  // Cancel once the last character is out (here while Shift goes up after "?"): the typing stands.
  const cancel=new AbortController();({desktop,sent}=typist(state,{onKey:(sym,down)=>{if(sym===SHIFT_KEY&&!down)cancel.abort();}}));desktop.im=true;
  await desktop.type('ok?',{window:EDITOR.id},undefined,cancel.signal);assert.equal(typedOf(plain(sent)),'ok?');assert.deepEqual(sent.at(-1),[SHIFT_KEY,0]);
  // A key held, or Cancel, right before Shift would go down (after "a"): no Shift at all.
  ({desktop,sent}=typist(state,{onKey:(sym,down,_all,press)=>{if(sym===0x61&&!down)press(CTRL);}}));desktop.im=true;
  await assert.rejects(desktop.type('aA',{window:EDITOR.id}),/Stopped: a key you pressed may have combined with the typed text after 1 characters/);assert.deepEqual(sent,[[0x61,1],[0x61,0]]);
  const early=new AbortController();({desktop,sent}=typist(state,{onKey:(sym,down)=>{if(sym===0x61&&!down)early.abort();}}));desktop.im=true;
  await assert.rejects(desktop.type('aA',{window:EDITOR.id},undefined,early.signal),/^Error: Cancelled\.$/);assert.deepEqual(sent,[[0x61,1],[0x61,0]]);
  // Shift that cannot be released, twice: that is the error.
  ({desktop,sent}=typist(state));desktop.im=true;
  desktop.remote={NotifyKeyboardKeysym:async(_s,_o,sym,down)=>{sent.push([sym,down]);if(sym===SHIFT_KEY&&!down)throw new Error('refused');}};
  await assert.rejects(desktop.type('Av',{window:EDITOR.id}),/could not release Shift/);assert.equal(sent.filter(([sym,down])=>sym===SHIFT_KEY&&!down).length,3);
  // After Cancel the caller shows only "Cancelled.": the stuck Shift goes out as a warning of its own.
  const stuck=new AbortController(),warnings=[];({desktop,sent}=typist(state));desktop.im=true;desktop.on('warning',message=>warnings.push(message));
  desktop.remote={NotifyKeyboardKeysym:async(_s,_o,sym,down)=>{sent.push([sym,down]);if(sym===SHIFT_KEY&&down)stuck.abort();if(sym===SHIFT_KEY&&!down)throw new Error('refused');}};
  await assert.rejects(desktop.type('Av',{window:EDITOR.id},undefined,stuck.signal),/could not release Shift/);assert.deepEqual(warnings,['NutType could not release Shift. Press and release Shift yourself.']);
  // A text field has focus but KWin has no input method set: typed as without one, any layout, any character.
  ({desktop,sent}=typist(state));desktop.im='field';desktop.layout=['de','','German'];
  await desktop.type('Café — Ok?',{window:EDITOR.id});assert.deepEqual(plain(sent),sent);assert.equal(typedOf(sent),'Café — Ok?');
  // KWin stops answering at the 20-character check: one plain reason.
  ({desktop,sent}=typist(state,{onKey:(_sym,down,all)=>{if(down&&downs(all)===5)desktop.im='fail';}}));
  await assert.rejects(desktop.type('a'.repeat(30),{window:EDITOR.id}),/^Error: Stopped: KWin did not say whether an input method is active after 20 characters\. Transcript saved\.$/);
});
