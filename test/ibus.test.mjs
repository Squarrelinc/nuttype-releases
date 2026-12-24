import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dbus from 'dbus-next';
import { joinIBus, ibusAddress } from '../src/platform/ibus.mjs';

// A fake IBus daemon: joined sources belong to a connection; when it closes, IBus forgets the source in use (as the
// real one does). restart(): a new daemon, with a new address and no source. slow: answers after that many ms.
function daemon(limit=2000){
  const d={source:'libpinyin',texts:[],log:[],buses:[],start:1,slow:0,limit,refuse:undefined,address:()=>`unix:path=/run/ibus-${d.start}`,restart(){d.start++;d.source=undefined;}};
  d.connect=address=>{
    const bus={handlers:[],joined:false,start:d.start,on(){},addMethodHandler:fn=>bus.handlers.push(fn),
      send:message=>{if(message.member==='CommitText'&&d.source==='nuttype')d.texts.push(message.body[0].value[2]);},
      disconnect:()=>{if(bus.joined&&!bus.closed&&bus.start===d.start)d.source=undefined;bus.closed=true;},
      call:async({member,body})=>{
        if(bus.closed||bus.start!==d.start)return new Promise(()=>{});
        if(d.slow)await new Promise(resolve=>setTimeout(resolve,d.slow));
        if(member==='Get'){if(!d.source)throw new Error('No global engine.');return {body:[new dbus.Variant('v',new dbus.Variant('(sa{sv}s)',['IBusEngineDesc',{},d.source]))]};}
        if(member==='RegisterComponent'){bus.joined=true;return {body:[]};}
        assert.equal(member,'SetGlobalEngine');if(body[0]===d.refuse)throw new Error('disabled');
        if(body[0]==='nuttype'&&d.lateSwitch){setTimeout(()=>{if(d.log.at(-1)!=='libpinyin')d.source='nuttype';},60);return new Promise(()=>{});}
        d.source=body[0];d.log.push(body[0]);
        if(body[0]==='nuttype'&&!d.dead)for(const fn of bus.handlers)fn(new dbus.Message({type:dbus.MessageType.METHOD_CALL,serial:1,sender:':1.0',path:'/com/squarrel/nuttype/Engine',interface:'org.freedesktop.IBus.Engine',member:'Enable'}));
        return {body:[]};
      }};
    assert.equal(address,d.address());d.buses.push(bus);return bus;
  };
  return d;
}
const put=text=>async commit=>commit(text);

test('IBus: text goes in while NutType is the source, over one kept connection; the user\'s source comes back each time and at quit',async()=>{
  const d=daemon(),ibus=joinIBus(d);
  await ibus.insert(async(commit,holds)=>{assert.equal(await holds(),true);commit('Hi ');commit('👍');});d.source='xkb:us::eng';await ibus.insert(put('ok'));
  assert.deepEqual(d.texts,['Hi ','👍','ok']);assert.deepEqual(d.log,['nuttype','libpinyin','nuttype','xkb:us::eng']);assert.equal(d.buses.length,1);
  await ibus.leave();assert.equal(d.source,'xkb:us::eng');assert.ok(d.buses.every(bus=>bus.closed));
  await joinIBus(d).leave();assert.equal(d.buses.length,2,'never joined: nothing to leave');
});

test('IBus slow: refused, but the connection and the user\'s source stay, and the next insert works; slow at quit: the source is set again',async()=>{
  const d=daemon(40),ibus=joinIBus(d);await ibus.insert(put('one'));
  d.slow=80;await assert.rejects(ibus.insert(put('lost')),/^Error: IBus did not answer\. Transcript saved; use Copy\.$/);
  d.slow=0;assert.equal(d.source,'libpinyin');assert.equal(d.buses.length,1);await ibus.insert(put('two'));assert.deepEqual(d.texts,['one','two']);
  d.slow=60;const left=ibus.leave();setTimeout(()=>{d.slow=0;},250);await left;assert.equal(d.source,'libpinyin');
});

test('IBus restarted, or without a source: joined again, and the last source known is set; none known, none running or a refusal inserts nothing',async()=>{
  let d=daemon(),ibus=joinIBus(d);await ibus.insert(put('one'));
  d.restart();await ibus.insert(put('two'));assert.deepEqual(d.texts,['one','two']);assert.equal(d.source,'libpinyin');assert.equal(d.buses.length,2);
  d=daemon();d.source=undefined;await assert.rejects(joinIBus(d).insert(put('x')),/^Error: IBus has no input source selected; pick one first\. Transcript saved; use Copy\.$/);
  d.source='libpinyin';d.refuse='nuttype';await assert.rejects(joinIBus(d).insert(put('x')),/^Error: IBus refused \(disabled\)/);assert.equal(d.source,'libpinyin');
  await assert.rejects(joinIBus({...d,address:()=>ibusAddress({XDG_CONFIG_HOME:'/nonexistent'})}).insert(put('x')),/^Error: IBus is not running/);assert.deepEqual(d.texts,[]);
});

test('IBus: a source the user picks during an insert stays, and the insert says text may be missing; a failed insert still switches back',async()=>{
  const d=daemon(),ibus=joinIBus(d);
  await assert.rejects(ibus.insert(async(commit,holds)=>{commit('a');d.source='xkb:us::eng';assert.equal(await holds(),false);commit('b');}),/^Error: The input source changed while NutType inserted text, so some may be missing\. Transcript saved\.$/);
  assert.deepEqual(d.texts,['a']);assert.equal(d.source,'xkb:us::eng');
  await assert.rejects(ibus.insert(async()=>{throw new Error('Cancelled.');}),/^Error: Cancelled\.$/);assert.equal(d.source,'xkb:us::eng');
});

test('IBus: a source that does not come back is reported, after a failed insert too; the next insert still returns to it',async()=>{
  const d=daemon(),ibus=joinIBus(d);d.refuse='libpinyin';
  const STUCK='IBus did not confirm the switch back to your input source: check it, and pick it again if needed\\.';
  await assert.rejects(ibus.insert(put('in')),new RegExp(`^Error: Some text may be missing \\(transcript saved\\)\\. ${STUCK}$`));assert.deepEqual(d.texts,['in']);
  await assert.rejects(ibus.insert(async()=>{throw new Error('Stopped.');}),error=>new RegExp(`^Stopped\\. ${STUCK}$`).test(error.message)&&error.trouble===error.message.slice('Stopped.'.length));
  d.refuse=undefined;await ibus.insert(put('ok'));assert.equal(d.source,'libpinyin');
});

test('IBus slow after the text went out: never success, and its late answer decides: the user\'s pick stays, else their source comes back',async()=>{
  for(const [picked,source] of [['xkb:us::eng','xkb:us::eng'],[undefined,'libpinyin']]){
    const d=daemon(40),ibus=joinIBus(d);
    await assert.rejects(ibus.insert(async commit=>{if(picked)d.source=picked;commit('x');d.slow=80;}),/^Error: Some text may be missing/);
    d.slow=0;await new Promise(resolve=>setTimeout(resolve,120));assert.equal(d.source,source);assert.deepEqual(d.texts,picked?[]:['x']);
  }
});

test('IBus slow to switch to NutType: refused, and the user\'s source is set behind the switch still on its way',async()=>{
  const d=daemon(30),ibus=joinIBus(d);d.lateSwitch=true;
  await assert.rejects(ibus.insert(put('x')),/^Error: IBus did not answer/);await new Promise(resolve=>setTimeout(resolve,80));
  assert.equal(d.source,'libpinyin');assert.deepEqual(d.log,['libpinyin']);assert.deepEqual(d.texts,[]);
});

test('IBus switched, but never started NutType: refused, and a source the user picked meanwhile stays',async()=>{
  for(const picked of [undefined,'xkb:us::eng']){
    const d=daemon(40),ibus=joinIBus(d);d.dead=true;if(picked)setTimeout(()=>{d.source=picked;},20);
    await assert.rejects(ibus.insert(put('x')),/^Error: IBus did not answer/);assert.equal(d.source,picked??'libpinyin');assert.deepEqual(d.texts,[]);
  }
});

test('IBus slow at quit: the source set again is the last one seen, a pick during an insert included; slow from the first insert on: never joined, so nothing is lost',async()=>{
  const slowly=async(d,ibus)=>{d.slow=60;const left=ibus.leave();setTimeout(()=>{d.slow=0;},250);await left;};
  let d=daemon(40),ibus=joinIBus(d);await assert.rejects(ibus.insert(async()=>{d.source='xkb:us::eng';}),/input source changed/);
  await slowly(d,ibus);assert.equal(d.source,'xkb:us::eng');
  d=daemon(40);ibus=joinIBus(d);d.slow=80;await assert.rejects(ibus.insert(put('x')),/did not answer/);
  await slowly(d,ibus);assert.equal(d.source,'libpinyin');
  d=daemon(40);ibus=joinIBus(d);d.slow=80;await assert.rejects(ibus.insert(put('x')),/did not answer/);d.slow=0;await ibus.insert(put('ok'));assert.deepEqual(d.texts,['ok']);
});

test('IBus address: this machine\'s live daemon for this Wayland display, and local sockets only',t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'nuttype-ibus-'));t.after(()=>fs.rmSync(home,{recursive:true,force:true}));fs.mkdirSync(path.join(home,'ibus/bus'),{recursive:true});
  const file=(machine,display,pid,address=`unix:path=/run/${machine}-${display},guid=1`)=>fs.writeFileSync(path.join(home,`ibus/bus/${machine}-unix-${display}`),`# IBus\nIBUS_ADDRESS=${address}\nIBUS_DAEMON_PID=${pid}\n`);
  const env={XDG_CONFIG_HOME:home},of=(more={})=>ibusAddress({...env,...more},'0123'),NONE=/^Error: IBus is not running/;
  assert.throws(of,NONE);file('4567','wayland-0',process.pid);assert.throws(of,NONE,'another machine');
  file('0123','wayland-1',process.pid);assert.throws(of,NONE,'another display');assert.equal(of({WAYLAND_DISPLAY:'wayland-1'}),'unix:path=/run/0123-wayland-1,guid=1');
  file('0123','wayland-0',999999999);assert.throws(of,NONE,'a daemon that is gone');file('0123','wayland-0',process.pid);assert.equal(of(),'unix:path=/run/0123-wayland-0,guid=1');
  for(const address of ['tcp:host=192.0.2.1,port=1','unixexec:path=/bin/sh','unix:path=/run/a;tcp:host=192.0.2.1,port=1']){file('0123','wayland-0',process.pid,address);assert.throws(of,NONE,address);assert.throws(()=>of({IBUS_ADDRESS:address}),NONE,address);}
});
