import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { defaults } from '../src/core/store.mjs';
import { discoverModels } from '../src/core/speech.mjs';
import { electronHub } from './electron-hub.mjs';
const directory=path.resolve('.test-data',`voice-${Date.now()}`);fs.mkdirSync(directory,{recursive:true});
const original=path.resolve('.test-data/speech.wav');assert.ok(fs.existsSync(original),'Run npm run test:speech to generate speech fixture.');
const fixture=path.join(directory,'capture.wav');fs.copyFileSync(original,fixture);
const state=defaults();state.settings.modelPath=discoverModels().find(x=>/parakeet/i.test(x.name))?.path;assert.ok(state.settings.modelPath);
state.settings.autoPaste=false;state.settings.llmUrl=process.env.NUTTYPE_LLM_URL??'';state.settings.llmModel=process.env.NUTTYPE_LLM_MODEL??'';fs.writeFileSync(path.join(directory,'nuttype.json'),JSON.stringify(state));
const environment={...process.env,NUTTYPE_TEST:'1',NUTTYPE_DATA_DIR:directory};delete environment.ELECTRON_RUN_AS_NODE;
const app=await electron.launch({args:['.','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream',`--use-file-for-fake-audio-capture=${fixture}`],env:environment,timeout:120000});
try{
  const page=await electronHub(app);page.setDefaultTimeout(20000);await page.waitForSelector('#practice');
  await page.evaluate(()=>window.nuttype.call('record',{destination:'draft'}));
  // The status names the input when the OS reports one; the recording phase is the stable signal.
  await page.waitForFunction(()=>document.body.dataset.phase==='recording');
  await page.waitForTimeout(10500);await page.evaluate(()=>window.nuttype.call('stop'));
  await page.waitForFunction(()=>/Friday/i.test(document.querySelector('#practice').value),{},{timeout:120000});
  const current=await page.evaluate(()=>window.nuttype.call('state'));assert.equal(current.history.length,1);assert.match(current.history[0].raw,/local voice model/i);
  assert.match(await page.getByRole('textbox',{name:'Practice dictation'}).inputValue(),/Friday/i);
  if(state.settings.llmUrl&&state.settings.llmModel){
    const command=path.join(directory,'command.wav'),instruction='Change Friday to Saturday.';
    if(process.platform==='win32')execFileSync('powershell.exe',['-NoProfile','-Command',`Add-Type -AssemblyName System.Speech; $voice=New-Object System.Speech.Synthesis.SpeechSynthesizer; $voice.SetOutputToWaveFile('${command.replaceAll("'","''")}'); $voice.Speak('${instruction}'); $voice.Dispose()`]);
    else execFileSync('espeak-ng',['-w',command,instruction]);
    execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-y','-i',command,'-af','apad=whole_dur=12',fixture]);
    await page.evaluate(()=>window.nuttype.call('record',{destination:'external',mode:'command'}));
    await page.waitForFunction(()=>document.querySelector('#status').textContent==='Speak your editing instruction…',{},{polling:100});await page.waitForTimeout(10500);await page.evaluate(()=>window.nuttype.call('stop'));
    await page.waitForFunction(()=>/Saturday/i.test(document.querySelector('#practice')?.value??''),{},{timeout:120000,polling:100});
    const edited=await page.evaluate(()=>window.nuttype.call('state'));assert.equal(edited.undoDestination,'draft');assert.match(edited.history[0].command,/Saturday/i);assert.match(edited.history[0].text,/Saturday/i);assert.doesNotMatch(edited.history[0].text,/Friday/i);assert.match(edited.history[0].raw,/Friday/i);
    console.log('Spoken command passes real microphone fixture, local ASR and local LLM while preserving original words.');
    await page.getByRole('button',{name:'Undo rewrite',exact:true}).click();await page.waitForFunction(()=>!document.querySelector('#practice')?.value.includes('Saturday'),{},{polling:100});assert.match(await page.getByRole('textbox',{name:'Practice dictation'}).inputValue(),/Friday/i);
    for(const autoPaste of [false,true]){
      await page.evaluate(autoPaste=>window.nuttype.call('settings',{settings:{autoPaste}}),autoPaste);
      const before=await page.getByRole('textbox',{name:'Practice dictation'}).inputValue();
      const result=await page.evaluate(()=>window.nuttype.call('transform',{id:'polish'}));
      await page.waitForFunction(text=>document.querySelector('#practice')?.value.endsWith(text),result.text);
      assert.equal((await page.evaluate(()=>window.nuttype.call('state'))).undoDestination,'draft');
      await page.getByRole('button',{name:'Undo rewrite',exact:true}).click();
      await page.waitForFunction(text=>document.querySelector('#practice')?.value===text,`${before} ${edited.history[0].text}`);
    }
    console.log('External command and selection-less Polish route Undo to delivered draft with auto-paste off/on.');
    await page.getByRole('button',{name:'Paste latest',exact:true}).click();
    const bar=app.windows().find(window=>window.url().endsWith('/overlay.html'));await bar.getByRole('button',{name:'Paste latest text',exact:true}).click();
    await bar.waitForFunction(()=>document.querySelector('#message').textContent.includes('Native input unavailable'),{},{polling:100});
    assert.equal(await bar.getByRole('button',{name:'Copy latest text',exact:true}).isVisible(),true);
    console.log('Hub Undo restores original draft; hub/bar Paste controls reach native backend with safe unavailable fallback.');
    await page.getByRole('button',{name:'Transforms',exact:true}).click();await page.getByRole('textbox',{name:'Source text',exact:true}).fill('Bonjour mon ami.');await page.getByRole('combobox',{name:'Transform',exact:true}).selectOption('translate');await page.getByRole('button',{name:'Rewrite locally',exact:true}).click();
    await page.waitForFunction(()=>/hello|hi/i.test(document.querySelector('#transform-result').textContent),{},{polling:100,timeout:90000});
    await page.getByRole('button',{name:'Undo rewrite',exact:true}).click();await page.waitForFunction(()=>document.querySelector('#transform-result').textContent==='Bonjour mon ami.',{},{polling:100});
    console.log('Transform UI rewrite/Undo preserves source and restores original result.');
  }
  await page.evaluate(async()=>{await window.nuttype.call('record',{destination:'draft'});await window.nuttype.call('cancel');});
  await page.waitForFunction(()=>document.querySelector('#status').textContent==='Cancelled.');
  console.log('Real voice flow passes: Chromium audio capture, resampling, local GPU ASR, cleaned text, history persistence and cancellation.');
}finally{const page=app.windows().find(window=>window.url().endsWith('/index.html'));await page?.evaluate(()=>window.nuttype.call('cancel')).catch(()=>{});await app.close();}
