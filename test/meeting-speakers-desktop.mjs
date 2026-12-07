import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { defaults } from '../src/core/store.mjs';
import { discoverModels } from '../src/core/speech.mjs';
import { electronHub } from './electron-hub.mjs';
const directory=path.resolve('.test-data',`meeting-speakers-${Date.now()}`);fs.mkdirSync(directory,{recursive:true});
const state=defaults();state.settings.modelPath=discoverModels().find(x=>/parakeet/i.test(x.name))?.path;
state.settings.diarizationModelPath=process.env.NUTTYPE_SPEAKER_MODEL??path.resolve('.test-data/models/sortformer-Q8_0.gguf');
fs.writeFileSync(path.join(directory,'nuttype.json'),JSON.stringify(state));
const audio=fs.readFileSync('.test-data/speakers.f32');
const env={...process.env,NUTTYPE_TEST:'1',NUTTYPE_DATA_DIR:directory};delete env.ELECTRON_RUN_AS_NODE;
const app=await electron.launch({args:['.'],env,timeout:120000});
try{
  const page=await electronHub(app);page.setDefaultTimeout(30000);
  const id=await page.evaluate(async bytes=>{const item=await window.nuttype.call('meeting-create',{title:'Two synthetic speakers'});await window.nuttype.call('meeting-chunk',{id:item.id,start:0,audio:new Uint8Array(bytes).buffer});await window.nuttype.call('meeting-stop');return item.id;},Array.from(audio));
  await page.getByRole('button',{name:'Meetings',exact:true}).click();
  await page.getByRole('button',{name:'Two synthetic speakers',exact:true}).click();
  await page.getByRole('button',{name:'Detect speakers',exact:true}).click();await page.waitForFunction(()=>document.querySelector('#notice')?.textContent.includes('Speaker detection ready'),{},{timeout:120000});
  const detected=await page.evaluate(()=>window.nuttype.call('state'));const meeting=detected.meetings.find(x=>x.id===id);
  assert.equal(new Set(meeting.segments.map(x=>x.speaker)).size,2);assert.match(meeting.segments.map(x=>x.text).join(' '),/Hello,? Sam/i);assert.ok(meeting.originalSegments.length);assert.ok(meeting.diarization.backend);
  await page.getByRole('button',{name:'Restore original transcript',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('#notice')?.textContent.includes('Original transcript restored'));
  const restored=await page.evaluate(()=>window.nuttype.call('state'));assert.equal(restored.meetings[0].originalSegments,undefined);assert.match(restored.meetings[0].segments[0].text,/Friday/i);
  console.log('Desktop meeting speaker flow passes: saved audio, real two-speaker detection, ASR word alignment and original transcript restore.');
}finally{await app.close();}
