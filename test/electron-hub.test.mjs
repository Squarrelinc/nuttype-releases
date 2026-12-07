import test from 'node:test';
import assert from 'node:assert/strict';
import { electronHub } from './electron-hub.mjs';

test('Electron hub selector accepts main window registered after overlay',async()=>{
  const overlay={url:()=> 'file:///renderer/overlay.html'};
  let loaded=false;
  const hub={url:()=> 'file:///renderer/index.html',waitForLoadState:async()=>{loaded=true;}};
  const started=Date.now();
  const app={firstWindow:async()=>overlay,windows:()=>Date.now()-started>=80?[overlay,hub]:[overlay]};
  assert.equal(await electronHub(app),hub);
  assert.equal(loaded,true);
});
