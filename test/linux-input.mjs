import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import path from 'node:path';
import { electronHub } from './electron-hub.mjs';
import { LinuxDesktop } from '../src/platform/linux.mjs';
assert.equal(process.platform,'linux');
const env={...process.env,NUTTYPE_TEST:'1',NUTTYPE_DATA_DIR:path.resolve('.test-data',`linux-input-${Date.now()}`)};delete env.ELECTRON_RUN_AS_NODE;
const app=await electron.launch({args:['.'],env,timeout:120000});
const desktop=new LinuxDesktop();
const request=desktop.request.bind(desktop);desktop.request=async(...args)=>{console.log(`${args[1]} requested`);const result=await request(...args);console.log(`${args[1]} complete`);return result;};
try{
  const page=await electronHub(app);
  const screenSaver=await desktop.bus.getProxyObject('org.freedesktop.ScreenSaver','/ScreenSaver');
  if(await screenSaver.getInterface('org.freedesktop.ScreenSaver').GetActive())throw new Error('Desktop is locked. Unlock desktop before native input verification.');
  console.log('Requesting Linux shortcut and keyboard input permissions. Accept NutType prompt on desktop if shown.');
  await desktop.start({dictate:'CTRL+ALT+J',toggle:'CTRL+ALT+K'});await desktop.enableInput();
  await page.getByRole('textbox',{name:'Practice dictation'}).fill('');await page.getByRole('textbox',{name:'Practice dictation'}).focus();
  await app.evaluate(async({clipboard,ClipboardItem,BrowserWindow})=>{const items=await clipboard.read();globalThis.nuttypeClipboardTest=await Promise.all(items.map(async item=>new ClipboardItem(Object.fromEntries(await Promise.all(item.types.map(async type=>[type,await item.getType(type)]))))));BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().endsWith('/index.html')).focus();await clipboard.writeText('NutType Linux portal paste test.');});
  await page.getByRole('textbox',{name:'Practice dictation'}).click();await desktop.paste(await desktop.context());
  await page.waitForFunction(()=>document.querySelector('#practice')?.value==='NutType Linux portal paste test.');
  console.log('Linux native portal paste passes in isolated NutType text target.');
}finally{
  await app.evaluate(async({clipboard})=>{if(await clipboard.readText()==='NutType Linux portal paste test.'&&globalThis.nuttypeClipboardTest){if(globalThis.nuttypeClipboardTest.length)await clipboard.write(globalThis.nuttypeClipboardTest);else clipboard.clear();}}).catch(()=>{});
  await desktop.close();
  await app.close();
}
