import dbus from 'dbus-next';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { KeyMonitor } from './keyboard.mjs';
import { keysOf, isHold } from '../renderer/shortcut.mjs';

const holds=bindings=>Object.values(bindings).some(value=>value&&isHold(keysOf(value)));
const ACCESS='NutType cannot read the keyboard, so hold shortcuts such as Control+Super do not work. Allow it with a udev rule, for example /etc/udev/rules.d/70-nuttype-input.rules containing: SUBSYSTEM=="input", KERNEL=="event*", ENV{ID_INPUT_KEYBOARD}=="1", TAG+="uaccess". Then log out and in again.';

export class LinuxDesktop extends EventEmitter {
  constructor(){super();this.bus=dbus.sessionBus();this.bus.on('error',error=>this.emit('warning',error.message));this.available=false;}
  async request(iface,method,args=[],options={}){
    const token=`nuttype_${randomBytes(8).toString('hex')}`;
    const unique=this.bus.name.slice(1).replaceAll('.','_');
    const requestPath=`/org/freedesktop/portal/desktop/request/${unique}/${token}`;
    const xml='<node><interface name="org.freedesktop.portal.Request"><method name="Close"/><signal name="Response"><arg type="u"/><arg type="a{sv}"/></signal></interface></node>';
    const object=await this.bus.getProxyObject('org.freedesktop.portal.Desktop',requestPath,xml);
    const response=object.getInterface('org.freedesktop.portal.Request');
    let timer;
    const result=new Promise((resolve,reject)=>{timer=setTimeout(()=>reject(new Error('Desktop permission request timed out.')),300000);response.once('Response',(code,data)=>{clearTimeout(timer);code===0?resolve(data):reject(new Error('Desktop permission declined. Use Copy transcript.'));});});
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
      this.available=true;
    }catch(error){
      // Portal missing: keyboard shortcuts keep working; paste reports its own error when used.
      if(!this.keys)throw error;
      this.notice=`Desktop portal unavailable, so NutType cannot paste: ${error.message}`;
    }
  }
  async enableInput(){
    if(!this.remote)throw new Error('Linux input portal unavailable.');
    const created=await this.request(this.remote,'CreateSession');this.remoteSession=created.session_handle.value;
    await this.request(this.remote,'SelectDevices',[this.remoteSession],{types:new dbus.Variant('u',1)});
    const result=await this.request(this.remote,'Start',[this.remoteSession,'']);
    if(!(result.devices?.value&1))throw new Error('Keyboard permission not granted.');
    return true;
  }
  async context(){return {app:'',title:'',nativeContext:false,window:'wayland-focus',warning:'Wayland does not expose focused field context. Review target before insertion.'};}
  async paste(){
    if(!this.remoteSession)throw new Error('Enable desktop input permission in Settings, or use Copy transcript.');
    // Wayland compositor owns focus. A visible user action authorizes the paste.
    await this.remote.NotifyKeyboardKeycode(this.remoteSession,{},29,1);
    try{await this.remote.NotifyKeyboardKeycode(this.remoteSession,{},47,1);await this.remote.NotifyKeyboardKeycode(this.remoteSession,{},47,0);}
    finally{await this.remote.NotifyKeyboardKeycode(this.remoteSession,{},29,0);}
    return true;
  }
  async bind(bindings){if(this.keys){this.keys.bind(bindings);return true;}throw new Error(holds(bindings)?ACCESS:'Restart NutType after changing Linux portal shortcuts.');}
  async close(){
    this.keys?.close();
    for(const session of [this.shortcutSession,this.remoteSession].filter(Boolean)){try{const obj=await this.bus.getProxyObject('org.freedesktop.portal.Desktop',session);await obj.getInterface('org.freedesktop.portal.Session').Close();}catch{}}
    this.bus.disconnect();
  }
}
