import { _electron as electron } from 'playwright';
import path from 'node:path';
import assert from 'node:assert/strict';
import { electronHub, electronArgs } from './electron-hub.mjs';
// NUTTYPE_SMOKE=1: no speech model needed; proves hub, stored state and native speech library load.
const executable=process.env.NUTTYPE_EXECUTABLE||path.resolve('dist/win-unpacked/NutType.exe');
const smoke=process.env.NUTTYPE_SMOKE==='1',expected=process.env.NUTTYPE_EXPECT_VERSION;
const env={...process.env,NUTTYPE_TEST:'1',NUTTYPE_DATA_DIR:path.resolve('.test-data',`packaged-${Date.now()}`)};delete env.ELECTRON_RUN_AS_NODE;
const app=await electron.launch({executablePath:executable,args:electronArgs,env,timeout:120000});
try{
  const page=await electronHub(app);await page.waitForSelector('#nav');
  const version=await app.evaluate(({app})=>app.getVersion());
  if(expected)assert.equal(version,expected);
  if(smoke){
    const state=await page.evaluate(()=>window.nuttype.call('state'));assert.equal(typeof state.settings,'object');
    const backends=(await page.evaluate(()=>window.nuttype.call('backends'))).map(x=>x.kind);assert.ok(backends.includes('cpu'),`no CPU backend: ${backends}`);
    // The speech catalog ships inside the package and the managed model folder works there. Releases before 0.1.23 have no
    // catalog: release health checks such an older release before a rollback to it, so it skips this check for them.
    const hasCatalog=!expected||expected.localeCompare('0.1.23',undefined,{numeric:true})>=0;
    const catalog=hasCatalog?await page.evaluate(()=>window.nuttype.call('models-catalog')):null;
    if(hasCatalog){assert.equal(catalog?.error,'');assert.ok(catalog.models.length>=50,`catalog has ${catalog.models.length} models`);}
    // Windows makes small windows larger: on every edge the resting bar must still end at the taskbar, not behind it (2: display scaling rounds).
    if(process.platform==='win32')for(const edge of ['left','right','bottom']){
      await app.evaluate(({screen},edge)=>{const {x,y,width,height}=screen.getPrimaryDisplay().workArea;const at={left:{x:x+9,y:y+height/2},right:{x:x+width-9,y:y+height/2},bottom:{x:x+width/2,y:y+height-9}}[edge];screen.getCursorScreenPoint=()=>at;},edge);
      for(const act of ['drag','drop'])await page.evaluate(act=>window.nuttype.call('bar',{act,x:20,y:20}),act);
      assert.equal((await page.evaluate(()=>window.nuttype.call('state'))).bar.edge,edge);
      const {bar,area,shown}=await app.evaluate(({BrowserWindow,screen})=>{const bar=BrowserWindow.getAllWindows().find(window=>window.webContents.getURL().endsWith('/overlay.html'));return {bar:bar.getBounds(),area:screen.getPrimaryDisplay().workArea,shown:bar.isVisible()&&bar.isAlwaysOnTop()};});
      assert.ok(shown&&bar.x>=area.x-2&&bar.y>=area.y-2&&bar.x+bar.width<=area.x+area.width+2&&bar.y+bar.height<=area.y+area.height+2,`bar off its ${edge} edge: ${JSON.stringify({shown,bar,area})}`);
    }
    console.log(JSON.stringify({packaged:true,smoke:true,version,backends,models:catalog?.models.length??null}));
  }else{
    const info=await page.evaluate(()=>window.nuttype.call('model-load'));assert.match(info.backend,/Vulkan|CPU|cpu|vulkan/);
    console.log(JSON.stringify({packaged:true,version,model:info.variant,backend:info.backend,device:info.device}));
  }
}
finally{await app.close();}
