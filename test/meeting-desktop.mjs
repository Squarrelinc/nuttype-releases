import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { defaults } from '../src/core/store.mjs';
import { discoverModels } from '../src/core/speech.mjs';
import { electronHub } from './electron-hub.mjs';
const directory=path.resolve('.test-data',`meeting-${Date.now()}`);fs.mkdirSync(directory,{recursive:true});
const fixture=path.resolve('.test-data/speech.wav');assert.ok(fs.existsSync(fixture));
const state=defaults();state.settings.modelPath=discoverModels().find(x=>/parakeet/i.test(x.name))?.path;
state.settings.llmUrl=process.env.NUTTYPE_LLM_URL??'';state.settings.llmModel=process.env.NUTTYPE_LLM_MODEL??'';
assert.ok(state.settings.llmUrl&&state.settings.llmModel,'Configure local language model for real meeting verification.');
fs.writeFileSync(path.join(directory,'nuttype.json'),JSON.stringify(state));
const env={...process.env,NUTTYPE_TEST:'1',NUTTYPE_DATA_DIR:directory};delete env.ELECTRON_RUN_AS_NODE;
const app=await electron.launch({args:['.','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream',`--use-file-for-fake-audio-capture=${fixture}`],env,timeout:120000});
try{
  const page=await electronHub(app);page.setDefaultTimeout(30000);page.on('dialog',dialog=>dialog.dismiss());
  await page.getByRole('button',{name:'Meetings',exact:true}).click();await page.getByRole('button',{name:'+ New meeting'}).click();
  await page.getByRole('textbox',{name:'Meeting title',exact:true}).fill('Synthetic local meeting');await page.getByRole('button',{name:'Continue',exact:true}).click();
  await page.getByRole('button',{name:'Pause',exact:true}).waitFor();await page.waitForTimeout(10000);await page.getByRole('button',{name:'Pause',exact:true}).click();
  await page.getByRole('button',{name:'Resume',exact:true}).waitFor({timeout:120000});await page.getByRole('button',{name:'Stop meeting',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('#meeting-transcript')?.textContent.includes('Friday'));
  await page.getByRole('button',{name:'Summary / actions',exact:true}).click();await page.waitForFunction(()=>document.querySelector('#notice')?.textContent.includes('Summary ready'),{},{timeout:90000});
  await page.getByRole('textbox',{name:'Question',exact:true}).fill('When should we bring the demo?');await page.getByRole('button',{name:'Ask local model',exact:true}).first().click();await page.waitForFunction(()=>/Friday/i.test(document.querySelector('#meeting-answer')?.textContent??''),{},{timeout:90000});
  const current=await page.evaluate(()=>window.nuttype.call('state'));assert.equal(current.meetings[0].status,'complete');assert.match(current.meetings[0].segments[0].text,/Friday/);assert.match(current.meetings[0].summary,/Friday/i);assert.ok(current.meetings[0].audioFiles.length);
  console.log('Real meeting flow passes: capture, pause/stop, durable audio, GPU transcript, local summary and grounded meeting chat.');
}finally{await app.close();}
