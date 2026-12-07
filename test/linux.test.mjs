import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { LinuxDesktop } from '../src/platform/linux.mjs';
test('portal session requests supply both tokens and subscribe before method call',async()=>{
  const response=new EventEmitter();let options;
  const bus={name:':1.42',getProxyObject:async()=>({getInterface:()=>response})};
  const iface={CreateSession:async value=>{options=value;assert.equal(response.listenerCount('Response'),1);response.emit('Response',0,{session_handle:{value:'/session/test'}});}};
  const result=await LinuxDesktop.prototype.request.call({bus},iface,'CreateSession');
  assert.match(options.handle_token.value,/^nuttype_[a-f0-9]+$/);assert.match(options.session_handle_token.value,/^nuttype_[a-f0-9]+_session$/);assert.equal(result.session_handle.value,'/session/test');
});
