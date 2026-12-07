import dbus from 'dbus-next';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';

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
    const portal=await this.bus.getProxyObject('org.freedesktop.portal.Desktop','/org/freedesktop/portal/desktop');
    try{await portal.getInterface('org.freedesktop.host.portal.Registry').Register('com.squarrel.nuttype',{});}catch(error){throw new Error(`Install NutType Linux launcher before enabling shortcuts: ${error.message}`);}
    this.shortcuts=portal.getInterface('org.freedesktop.portal.GlobalShortcuts');
    const created=await this.request(this.shortcuts,'CreateSession');this.shortcutSession=created.session_handle.value;
    const keys=Object.entries(bindings).filter(([,value])=>value).map(([id,value])=>[id,{description:new dbus.Variant('s',`NutType ${id}`),preferred_trigger:new dbus.Variant('s',(value==='Escape'?'CTRL+LOGO+Escape':value).replaceAll('Super','LOGO').replaceAll('Control','CTRL'))}]);
    await this.request(this.shortcuts,'BindShortcuts',[this.shortcutSession,keys,'']);
    this.shortcuts.on('Activated',(session,id)=>{if(session===this.shortcutSession)this.emit('pressed',id);});
    this.shortcuts.on('Deactivated',(session,id)=>{if(session===this.shortcutSession)this.emit('released',id);});
    this.remote=portal.getInterface('org.freedesktop.portal.RemoteDesktop');
    this.available=true;
  }
  async enableInput(){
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
  async bind(){throw new Error('Restart NutType after changing Linux portal shortcuts.');}
  async close(){
    for(const session of [this.shortcutSession,this.remoteSession].filter(Boolean)){try{const obj=await this.bus.getProxyObject('org.freedesktop.portal.Desktop',session);await obj.getInterface('org.freedesktop.portal.Session').Close();}catch{}}
    this.bus.disconnect();
  }
}
