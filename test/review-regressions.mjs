import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { defaults } from '../src/core/store.mjs';
import { electronHub } from './electron-hub.mjs';
const directory=path.resolve('.test-data',`review-regressions-${Date.now()}`),audio=path.join(directory,'audio');fs.mkdirSync(audio,{recursive:true});
fs.writeFileSync(path.join(directory,'nuttype.json'),JSON.stringify(defaults()));
const recovery=path.join(audio,'pending.f32'),orphan=path.join(audio,'orphan.wav'),old=new Date(Date.now()-3*86400000);
for(const file of [recovery,orphan]){fs.writeFileSync(file,Buffer.alloc(6400));fs.utimesSync(file,old,old);}
const env={...process.env,NUTTYPE_TEST:'1',NUTTYPE_DATA_DIR:directory};delete env.ELECTRON_RUN_AS_NODE;
const app=await electron.launch({args:['.'],env,timeout:120000});
const storeModule=path.resolve('src/core/store.mjs');
try{
  const page=await electronHub(app);page.setDefaultTimeout(30000);
  await app.evaluate(({dialog})=>{dialog.showOpenDialog=async()=>{throw new Error('Unexpected file dialog during active meeting.');};});
  assert.ok(fs.existsSync(recovery),'Startup must retain unrecovered audio.');assert.equal(fs.existsSync(orphan),false);
  assert.equal((await page.evaluate(()=>window.nuttype.call('recoveries')))[0].name,'pending.f32');
  const id=await page.evaluate(()=>window.nuttype.call('meeting-create',{title:'Active guard test'}));
  const remove=await page.evaluate(async id=>{try{await window.nuttype.call('entry-delete',{collection:'meetings',id});return '';}catch(error){return error.message;}},id.id);
  assert.match(remove,/Stop this meeting/);
  const replace=await page.evaluate(async()=>{try{await window.nuttype.call('import');return '';}catch(error){return error.message;}});assert.match(replace,/Stop the meeting/);
  await app.evaluate(async(_,url)=>{const {Store}=process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')(url);globalThis.qaUpdate=Store.prototype.update;Store.prototype.update=function(mutator){return globalThis.qaUpdate.call(this,state=>{state.meetings=[];return mutator(state);});};},storeModule);
  try{await page.evaluate(()=>window.nuttype.call('meeting-stop'));}finally{await app.evaluate(async(_,url)=>{const {Store}=process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')(url);Store.prototype.update=globalThis.qaUpdate;delete globalThis.qaUpdate;},storeModule);}
  assert.equal((await page.evaluate(()=>window.nuttype.call('state'))).meetings.length,0);
  await page.evaluate(()=>window.nuttype.call('meeting-create',{title:'Stop storage failure'}));
  await app.evaluate(async()=>{const fs=process.getBuiltinModule('fs');globalThis.qaRename=fs.renameSync;fs.renameSync=(from,to)=>{if(String(to).endsWith('nuttype.json'))throw new Error('Synthetic store failure');return globalThis.qaRename(from,to);};});
  try{const failure=await page.evaluate(async()=>{try{await window.nuttype.call('meeting-stop');return '';}catch(error){return error.message;}});assert.match(failure,/Synthetic store failure/);}
  finally{await app.evaluate(async()=>{const fs=process.getBuiltinModule('fs');fs.renameSync=globalThis.qaRename;delete globalThis.qaRename;});}
  await page.evaluate(()=>window.nuttype.call('meeting-create',{title:'After failed stop'}));await page.evaluate(()=>window.nuttype.call('meeting-stop'));
  await page.getByRole('button',{name:'Scratchpad',exact:true}).click();await page.getByRole('textbox',{name:'Note title',exact:true}).fill('Saved draft');await page.getByRole('textbox',{name:'Note content'}).fill('Saved words.');
  await page.waitForFunction(()=>document.querySelector('#save-status')?.textContent==='Saved on this device.');
  await page.getByRole('textbox',{name:'Note content'}).fill('x'.repeat(2000001));
  page.once('dialog',dialog=>dialog.dismiss());await page.getByRole('button',{name:'History',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('#save-status')?.textContent.startsWith('Not saved.'));
  assert.equal(await page.getByRole('textbox',{name:'Note content'}).evaluate(el=>el.textContent.length),2000001);
  page.once('dialog',dialog=>dialog.accept());await page.getByRole('button',{name:'History',exact:true}).click();await page.getByRole('heading',{name:'Your voice leaves a trail.'}).waitFor();
  const saved=await page.evaluate(()=>window.nuttype.call('state'));assert.equal(saved.notes[0].content,'Saved words.');
  console.log('Review regressions pass: recovery retention, meeting delete/import guards, missing/failed stop recovery and explicit unsaved-note navigation.');
}finally{await app.evaluate(({app})=>app.exit(0)).catch(()=>{});await app.close().catch(()=>{});}
