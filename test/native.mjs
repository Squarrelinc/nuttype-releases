import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { WindowsDesktop } from '../src/platform/desktop.mjs';
import { electronHub } from './electron-hub.mjs';
if(process.platform!=='win32')throw new Error('Windows native input check runs on Windows only.');
const env={...process.env,NUTTYPE_TEST:'1',NUTTYPE_DATA_DIR:path.resolve('.test-data',`native-${Date.now()}`)};delete env.ELECTRON_RUN_AS_NODE;
const app=await electron.launch({args:['.'],env,timeout:120000});const desktop=new WindowsDesktop();
try{
  await desktop.start({dictate:'Control+Alt+Space'});
  const page=await electronHub(app);await page.waitForSelector('#practice');
  await app.evaluate(async({BrowserWindow,clipboard})=>{const hub=BrowserWindow.getAllWindows().find(w=>w.getTitle()==='NutType');hub.show();hub.focus();globalThis.originalClipboard=await clipboard.read();await clipboard.writeText('NutType clipboard sentinel');});
  await page.bringToFront();await page.getByRole('textbox',{name:'Practice dictation'}).fill('Synthetic target: ');await page.getByRole('textbox',{name:'Practice dictation'}).click();await page.getByRole('textbox',{name:'Practice dictation'}).press('End');await page.waitForTimeout(500);
  const context=await desktop.context();assert.equal(context.password,false);assert.ok(context.window);assert.match(context.title,/NutType/);
  await app.evaluate(async({clipboard})=>clipboard.writeText('Native insertion works.'));
  await desktop.paste(context);await page.waitForTimeout(700);console.log(JSON.stringify({target:context.app,control:context.control,actual:await page.getByRole('textbox',{name:'Practice dictation'}).inputValue()}));await page.waitForFunction(()=>document.querySelector('#practice').value.includes('Native insertion works.'));
  assert.equal(await page.getByRole('textbox',{name:'Practice dictation'}).inputValue(),'Synthetic target: Native insertion works.');
  console.log('Windows helper compiles, detects synthetic target, and sends native paste successfully.');
}finally{
  await app.evaluate(async({clipboard})=>{if(globalThis.originalClipboard?.length)await clipboard.write(globalThis.originalClipboard);else clipboard.clear();}).catch(()=>{});
  desktop.close();await app.close();
}
