import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { defaults } from '../src/core/store.mjs';
import { electronHub, electronArgs } from './electron-hub.mjs';
const directory=path.resolve('.test-data',`desktop-${Date.now()}`);fs.mkdirSync(directory,{recursive:true});
const data=defaults();fs.writeFileSync(path.join(directory,'nuttype.json'),JSON.stringify(data));
const errors=[];
// Held downloads: model downloads stay open until cancelled, so the journey needs no network.
// sconnect values as a Windows or Linux build has them, signed out: the Account row and the Transcribe with chooser show; no network.
const environment={...process.env,NUTTYPE_TEST:'1',NUTTYPE_TEST_HOLD_DOWNLOADS:'1',NUTTYPE_DATA_DIR:directory,NUTTYPE_TEST_SCONNECT:JSON.stringify({relay:'https://relay.example.test',fapi:'https://clerk.example.test',client:'cli'})};delete environment.ELECTRON_RUN_AS_NODE;
const launch=()=>electron.launch({args:[...electronArgs,'.', '--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream'],env:environment,timeout:120000});
// Speech server stub: stalls every request until `transcript` is set, then answers transcription only. Language model calls always stall.
let transcript,stubRequests=0;
const stub=http.createServer((request,response)=>{stubRequests++;if(request.url==='/v1/transcribe'&&transcript){request.resume();request.on('end',()=>{response.setHeader('Content-Type','application/json');response.end(JSON.stringify({text:transcript}));});}});
await new Promise(done=>stub.listen(0,'127.0.0.1',done));const stubUrl=`http://127.0.0.1:${stub.address().port}`;
let instance=await launch();
try{
  const page=await electronHub(instance);page.on('pageerror',error=>errors.push(error.message));await page.waitForSelector('#nav button');
  await page.getByRole('button',{name:'Dictionary',exact:true}).click();await page.getByRole('button',{name:'+ Add word',exact:true}).click();
  await page.getByLabel('Preferred spelling').fill('NutType');await page.getByLabel('Recognized phrase / pronunciation').fill('nut type');await page.getByRole('button',{name:'Save',exact:true}).click();await page.getByRole('heading',{name:'NutType',exact:true}).waitFor();
  await page.getByRole('button',{name:'Snippets',exact:true}).click();await page.getByRole('button',{name:'+ Add snippet'}).click();await page.getByLabel('Spoken trigger').fill('my demo');await page.getByLabel('Exact expansion').fill('Local model demo.');await page.getByRole('button',{name:'Save',exact:true}).click();await page.getByRole('heading',{name:'my demo',exact:true}).waitFor();
  await page.getByRole('button',{name:'Scratchpad',exact:true}).click();await page.getByRole('textbox',{name:'Note title',exact:true}).fill('A real note');await page.getByRole('textbox',{name:'Note content'}).fill('A thought worth keeping.');await page.waitForFunction(()=>document.querySelector('#save-status')?.textContent==='Saved on this device.');
  await page.getByRole('textbox',{name:'Note content'}).fill('A later revision.');await page.waitForFunction(()=>document.querySelector('#save-status')?.textContent==='Saved on this device.');
  await page.getByRole('button',{name:'Versions',exact:true}).click();await page.getByRole('button',{name:'Restore',exact:true}).first().click();
  await page.waitForFunction(()=>document.querySelector('#note-editor')?.textContent==='A thought worth keeping.');
  const image=path.join(directory,'pixel.png');fs.writeFileSync(image,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl6cAAAAASUVORK5CYII=','base64'));
  const chooser=page.waitForEvent('filechooser');await page.getByRole('button',{name:'Image',exact:true}).click();await (await chooser).setFiles(image);
  await page.waitForFunction(()=>document.querySelector('#note-editor img')?.getAttribute('src')?.startsWith('data:image/png;base64,'));
  await page.waitForFunction(()=>document.querySelector('#save-status')?.textContent==='Saved on this device.');
  assert.match((await page.evaluate(()=>window.nuttype.call('state'))).notes[0].content,/<img src="data:image\/png;base64,/);
  await page.getByRole('button',{name:'History',exact:true}).click();await page.getByRole('heading',{name:'Your voice leaves a trail.'}).waitFor();
  await page.getByRole('button',{name:'Scratchpad',exact:true}).click();await page.getByRole('button',{name:'A real note',exact:true}).first().click();assert.equal(await page.getByRole('textbox',{name:'Note content'}).innerText(),'A thought worth keeping.');
  await page.evaluate(()=>{const editor=document.querySelector('#note-editor');editor.innerHTML='<img src=x onerror="window.pwned=true"><script>window.pwned=true</script><b>Safe</b>';editor.dispatchEvent(new Event('input'));});await page.waitForTimeout(700);
  await page.getByRole('button',{name:'Insights',exact:true}).click();await page.getByRole('heading',{name:'A little each day'}).waitFor();
  for(const label of ['Style','Transforms','Meetings','Environments','Sharing & access','Settings','Home']){await page.getByRole('button',{name:label,exact:true}).click();await page.waitForTimeout(80);}
  const calendar=path.join(directory,'calendar.ics'),start=new Date(Date.now()+3600000).toISOString().replace(/[-:]/g,'').replace(/\.\d{3}/,''),end=new Date(Date.now()+7200000).toISOString().replace(/[-:]/g,'').replace(/\.\d{3}/,'');
  fs.writeFileSync(calendar,['BEGIN:VCALENDAR','BEGIN:VEVENT','UID:nuttype-qa','SUMMARY:Calendar QA meeting',`DTSTART:${start}`,`DTEND:${end}`,'URL:https://meet.example.test/nuttype','END:VEVENT','END:VCALENDAR'].join('\r\n'));
  await instance.evaluate(({dialog},file)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});},calendar);
  await page.getByRole('button',{name:'Meetings',exact:true}).click();await page.getByRole('button',{name:'Import calendar .ics',exact:true}).click();await page.getByRole('heading',{name:'Calendar QA meeting',exact:true}).waitFor();
  const speechToken='T'.repeat(43),tokenFile=path.join(directory,'speech-token'),exported=path.join(directory,'export.json');
  await page.evaluate(()=>window.nuttype.call('settings',{settings:{speechServer:'http://127.0.0.1:9'}}));
  assert.equal(await page.evaluate(()=>window.nuttype.call('speech-token',{token:'short'}).then(()=>'saved',error=>error.message)).then(x=>/32 to 200/.test(x)),true);
  assert.equal((await page.evaluate(token=>window.nuttype.call('speech-token',{token}),speechToken)).speechTokenSet,true);
  if(process.platform!=='win32')assert.equal(fs.statSync(tokenFile).mode&0o777,0o600);
  await instance.evaluate(({dialog},file)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:file});},exported);
  await page.evaluate(()=>window.nuttype.call('export',{includeContent:true}));
  for(const file of [path.join(directory,'nuttype.json'),exported])assert.doesNotMatch(fs.readFileSync(file,'utf8'),new RegExp(speechToken));
  assert.doesNotMatch(JSON.stringify(await page.evaluate(()=>window.nuttype.call('state'))),new RegExp(speechToken));
  assert.equal((await page.evaluate(()=>window.nuttype.call('settings',{settings:{speechServer:'http://127.0.0.2:9'}}))).speechTokenSet,false);assert.equal(fs.existsSync(tokenFile),false);
  await page.evaluate(token=>window.nuttype.call('speech-token',{token}),speechToken);assert.equal((await page.evaluate(()=>window.nuttype.call('speech-token',{token:''}))).speechTokenSet,false);
  await page.evaluate(()=>window.nuttype.call('settings',{settings:{speechServer:'http://127.0.0.1:9'}}));await page.evaluate(token=>window.nuttype.call('speech-token',{token}),speechToken);
  // The one dictation bar: a pill at rest wherever it can stay on top; hover tools, dragging and the switch work live.
  const floatingAvailable=(await page.evaluate(()=>window.nuttype.call('state'))).floatingAvailable;
  const barWindow=()=>instance.evaluate(({BrowserWindow})=>{const window=BrowserWindow.getAllWindows().find(window=>window.webContents.getURL().endsWith('/overlay.html'));return {shown:window.isVisible(),...window.getBounds()};});
  const barIs=async expected=>{for(let i=0;i<100;i++){const now=await barWindow();if(Object.entries(expected).every(([key,value])=>now[key]===value))return;await page.waitForTimeout(50);}assert.deepEqual(await barWindow(),expected);};
  assert.equal(await instance.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().length),2,'the hub and one bar');
  if(floatingAvailable){
    await barIs({shown:true,width:56,height:12});
    const bar=instance.windows().find(window=>window.url().endsWith('/overlay.html'));
    // Headless input is window-relative: a real hover would chase the resize, so the pill gets its move event directly.
    await bar.locator('#bar').dispatchEvent('mousemove');await bar.getByRole('button',{name:'Dictate',exact:true}).hover();
    await bar.getByRole('tooltip').filter({hasText:'Dictate Ctrl + Win + Space'}).waitFor();
    for(const name of ['Meeting record','Scratchpad'])await bar.getByRole('button',{name,exact:true}).waitFor();
    await barIs({width:240,height:92});
    await bar.locator('#bar').dispatchEvent('mouseleave');await barIs({width:56});
    // Drag to the left edge (the cursor is stubbed: headless has none): it snaps there upright and is remembered.
    await instance.evaluate(({screen})=>{const {x,y,height}=screen.getPrimaryDisplay().workArea;globalThis.realCursor=screen.getCursorScreenPoint;globalThis.cursor={x:x+800,y:y+height-6};screen.getCursorScreenPoint=()=>globalThis.cursor;});
    const act=act=>page.evaluate(act=>window.nuttype.call('bar',{act,x:28,y:6}),act);
    await act('drag');await instance.evaluate(()=>{globalThis.cursor={x:40,y:300};});await act('drag');await act('drop');
    await barIs({x:0,width:12,height:56});assert.equal((await page.evaluate(()=>window.nuttype.call('state'))).bar.edge,'left');
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory,'nuttype.json'),'utf8')).bar.edge,'left');
    await bar.waitForFunction(()=>document.body.dataset.edge==='left');
    assert.match(await page.evaluate(()=>window.nuttype.call('bar',{act:'size',mode:'huge'}).then(()=>'',error=>error.message)),/Invalid request/);
    await instance.evaluate(({screen})=>{screen.getCursorScreenPoint=globalThis.realCursor;});
    await page.evaluate(()=>window.nuttype.call('floating-button',{on:false}));await barIs({shown:false});
    await page.evaluate(()=>window.nuttype.call('floating-button',{on:true}));await barIs({shown:true,width:12});
  }else await barIs({shown:false});
  // Settings: every saved field, and only those, saves by itself when changed. Model search and the paste path do not.
  await page.getByRole('button',{name:'Settings',exact:true}).click();
  const saved=async()=>(await page.evaluate(()=>window.nuttype.call('state'))).settings;
  const untilSaved=(key,value)=>page.waitForFunction(([key,value])=>window.nuttype.call('state').then(x=>x.settings[key]===value),[key,value]);
  assert.deepEqual(await page.evaluate(()=>[...document.querySelectorAll('[data-setting]')].map(x=>x.dataset.setting).sort()),['autoPaste','autoTransform','backend','context','diarizationModelPath','excludedApps','historyDays','language','learnCorrections','llmModel','llmUrl','retainAudio','speechServer','speechToken','startup','theme']);
  assert.equal(await page.getByRole('button',{name:'Save settings'}).count(),0);
  await page.locator('#language option[value=fr]').waitFor({state:'attached'});await page.getByLabel('Dictation language').selectOption({label:'French'});await untilSaved('language','fr');
  // The model list follows the dictation language.
  await page.waitForFunction(()=>document.querySelector('#model-language').value==='fr');await page.getByLabel('Dictation language').selectOption('auto');await untilSaved('language','auto');
  await page.getByLabel('Keep dictation audio for playback').check();await untilSaved('retainAudio',true);await page.getByLabel('Keep dictation audio for playback').uncheck();await untilSaved('retainAudio',false);
  // A refused address is not saved: it stays in the field, marked, until corrected.
  await page.getByLabel('Local language model',{exact:true}).fill('https://api.example.com/v1');await page.getByLabel('Model ID',{exact:true}).focus();
  await page.locator('#llmUrl[aria-invalid=true]').waitFor();assert.equal(await page.locator('#notice.error').isVisible(),true);assert.equal((await saved()).llmUrl,'');
  await page.getByLabel('Local language model',{exact:true}).fill('');await page.keyboard.press('Enter');await page.locator('#llmUrl:not([aria-invalid])').waitFor();assert.equal(await page.locator('#notice').isHidden(),true);
  // Press-to-set shortcut: click, hold keys, saved at once. Modifier-only saves on release; Esc cancels; overlap is refused and the old value stays.
  const field=page.locator('#scratchpadShortcut');
  await field.click();await page.keyboard.down('Control');await page.keyboard.down('Alt');await page.keyboard.press('KeyK');await page.keyboard.up('Alt');await page.keyboard.up('Control');
  await page.getByText('Shortcut saved: Ctrl + Alt + K.').waitFor();assert.equal(await field.inputValue(),'Control+Alt+K');
  assert.equal((await page.evaluate(()=>window.nuttype.call('state'))).settings.scratchpadShortcut,'Control+Alt+K');
  await field.click();await page.keyboard.press('Escape');assert.equal(await field.inputValue(),'Control+Alt+K');
  await field.click();await page.keyboard.down('Control');await page.keyboard.down('Meta');await page.keyboard.press('KeyD');await page.keyboard.up('Meta');await page.keyboard.up('Control');
  await page.getByText('Each shortcut needs its own keys',{exact:false}).waitFor();assert.equal(await field.inputValue(),'Control+Alt+K');
  assert.equal((await page.evaluate(()=>window.nuttype.call('state'))).settings.scratchpadShortcut,'Control+Alt+K');
  // Esc with a modifier held, or an unsupported key, cancels: a later modifier release saves nothing.
  await field.click();await page.keyboard.down('Control');await page.keyboard.down('Shift');await page.keyboard.press('Minus');await page.keyboard.up('Shift');await page.keyboard.up('Control');
  await page.getByText('Use letters, numbers, F1-F24 or Space. Nothing changed.').waitFor();assert.equal(await field.inputValue(),'Control+Alt+K');
  await field.click();await page.keyboard.down('Control');await page.keyboard.press('Escape');await page.keyboard.down('Alt');await page.keyboard.up('Alt');await page.keyboard.up('Control');
  assert.equal((await page.evaluate(()=>window.nuttype.call('state'))).settings.scratchpadShortcut,'Control+Alt+K');
  // Modifiers alone: refused for every action but push to talk, which may sit inside the Control+Super+key defaults (the added key cancels the hold).
  await field.click();await page.keyboard.down('Control');await page.keyboard.down('Meta');await page.keyboard.up('Meta');await page.keyboard.up('Control');
  await page.getByText('Only Push to talk can use modifiers alone',{exact:false}).waitFor();assert.equal(await field.inputValue(),'Control+Alt+K');
  const talk=page.locator('#dictationShortcut');
  await talk.click();await page.keyboard.down('Control');await page.keyboard.down('Meta');await page.keyboard.up('Meta');await page.keyboard.up('Control');
  await page.getByText('Shortcut saved: Ctrl + Win.').waitFor();assert.equal((await page.evaluate(()=>window.nuttype.call('state'))).settings.dictationShortcut,'Control+Super');
  if(floatingAvailable)assert.equal(await page.getByLabel('Show dictation bar at all times',{exact:true}).isChecked(),true);
  // Transcribe with, signed out: only the route used without a computer (the paired speech server here) and where to sign in; listing computers is refused.
  const transcribeWith=page.getByLabel('Transcribe with',{exact:true});assert.equal(await transcribeWith.isDisabled(),true);assert.deepEqual(await transcribeWith.locator('option').allInnerTexts(),['Your speech server (no signed-in computer)']);
  await page.locator('#transcribe-with-note',{hasText:'Sign in under Environments, Account, to transcribe on your other computers.'}).waitFor();
  assert.match(await page.evaluate(()=>window.nuttype.call('sconnect-computers').then(()=>'listed',error=>error.message)),/Sign in under Environments, Account, first\./);
  assert.deepEqual((({signedIn,pin,pinNote})=>({signedIn,pin,pinNote}))((await page.evaluate(()=>window.nuttype.call('state'))).sconnect),{signedIn:false,pin:null,pinNote:null});
  // Test and development runs never update themselves: the card says so and Check for updates is refused.
  await page.locator('#update-body',{hasText:'only in the released Windows and Linux apps'}).waitFor();
  await assert.rejects(page.evaluate(()=>window.nuttype.call('update-check')),/Updates are off in this build/);
  // Update all, not signed in: no other computers are listed and none is asked.
  assert.deepEqual(await page.evaluate(()=>window.nuttype.call('update-computers')),[]);assert.deepEqual(await page.evaluate(()=>window.nuttype.call('update-all')),{asked:[],note:''});
  // The Windows start-at-sign-in warning attaches to this row; a missing id would stop Settings before Save is wired.
  assert.equal(await page.locator('#startup-row .t3-row-text').count(),1);
  await page.getByText('Your speech server · then this computer',{exact:true}).waitFor();
  await page.getByText('Advanced',{exact:true}).click();await page.getByText('Saved for this server. Leave empty to keep.').waitFor();
  await page.getByLabel('Speech server',{exact:true}).fill('http://127.0.0.3:9');await page.keyboard.press('Tab');
  await page.getByText('Paste the device token from that server.').waitFor();
  // Saved in place: the route row follows main, no redraw.
  await page.getByText('This computer · speech server has no pairing token',{exact:true}).waitFor();
  await transcribeWith.locator('option',{hasText:/^This computer$/}).waitFor({state:'attached'});
  // A saved token leaves the field empty, so it never lingers beside another server's address.
  await page.getByLabel('Speech server token',{exact:true}).fill(speechToken);await page.keyboard.press('Tab');
  await page.getByText('Saved for this server. Leave empty to keep.').waitFor();assert.equal(await page.getByLabel('Speech server token',{exact:true}).inputValue(),'');
  // A token typed beside a refused address is not saved for the old server, nor kept for the next address.
  const serverField=page.getByLabel('Speech server',{exact:true}),tokenField=page.getByLabel('Speech server token',{exact:true}),savedToken=fs.readFileSync(tokenFile,'utf8');
  await serverField.fill('gpu-box:8754');await page.keyboard.press('Tab');await page.locator('#speechServer[aria-invalid=true]').waitFor();
  await tokenField.fill('U'.repeat(43));await page.keyboard.press('Tab');await page.locator('#speechToken[aria-invalid=true]').waitFor();assert.equal(fs.readFileSync(tokenFile,'utf8'),savedToken);assert.equal(await tokenField.inputValue(),'');
  await serverField.fill('http://127.0.0.4:9');await page.keyboard.press('Tab');await untilSaved('speechServer','http://127.0.0.4:9');assert.equal(fs.existsSync(tokenFile),false);
  await tokenField.fill('U'.repeat(43));await page.keyboard.press('Tab');await page.locator('#speechToken:not([aria-invalid])').waitFor();assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile,'utf8')),{origin:'http://127.0.0.4:9',token:'U'.repeat(43)});
  await page.getByRole('button',{name:'Forget token',exact:true}).click();await page.getByText('Paste the device token from that server.').waitFor();assert.equal(await page.getByRole('button',{name:'Forget token',exact:true}).count(),0);assert.equal(fs.existsSync(tokenFile),false);
  await page.evaluate(()=>window.nuttype.call('settings',{settings:{speechServer:''}}));
  // Cloud relay card: state carries status only, a bad code is refused before any file or network use.
  const cloud=(await page.evaluate(()=>window.nuttype.call('state'))).cloud;
  assert.deepEqual(Object.keys(cloud).sort(),['available','name','paired','pending','relay','selected','signedIn']);assert.equal(cloud.paired,false);
  assert.match(await page.evaluate(()=>window.nuttype.call('cloud-pair',{code:'nuttype1:bad'}).then(()=>'paired',error=>error.message)),/not a NutType pairing code|system keychain/);
  assert.equal(fs.existsSync(path.join(directory,'cloud-relay')),false);
  await page.getByRole('button',{name:'Environments',exact:true}).click();await page.getByRole('heading',{name:'Cloud relay',exact:true}).waitFor();
  // Account row: Windows signs in and links this computer (tunnel download); Linux only signs in, to use other computers.
  const hosting=process.platform==='win32';assert.equal((await page.evaluate(()=>window.nuttype.call('state'))).sconnect.hosting,hosting);
  await page.locator('#account-text',{hasText:hosting?'downloads Cloudflare\'s tunnel program':'Sign in to transcribe on your other computers.'}).waitFor();await page.locator('#account-actions').getByRole('button',{name:'Sign in',exact:true}).waitFor();
  // Environments rows follow main in place: the loopback listener starting and stopping, on a free port.
  const freePort=await new Promise(done=>{const probe=http.createServer().listen(0,'127.0.0.1',()=>{const {port}=probe.address();probe.close(()=>done(port));});});
  await page.evaluate(port=>window.nuttype.call('settings',{settings:{relayPort:port,relayEnabled:true}}),freePort);
  await page.locator('#relay-badge',{hasText:'Relay on'}).waitFor();await page.locator('#relay-text',{hasText:`loopback port ${freePort}`}).waitFor();
  await page.evaluate(()=>window.nuttype.call('settings',{settings:{relayEnabled:false}}));await page.locator('#relay-badge',{hasText:'Relay off'}).waitFor();
  // Sharing & access: the relay checkbox lives under Other ways to connect, which stays open when the toggle redraws the page.
  await page.getByRole('button',{name:'Sharing & access',exact:true}).click();await page.locator('#other-ways > summary').click();
  await page.locator('#relay-enabled').click();await page.waitForFunction(()=>document.getElementById('relay-enabled')?.checked===true);
  assert.equal(await page.locator('#other-ways').evaluate(x=>x.open),true);assert.equal((await page.evaluate(()=>window.nuttype.call('state'))).settings.relayEnabled,true);
  await page.locator('#relay-enabled').click();await page.waitForFunction(()=>document.getElementById('relay-enabled')?.checked===false);
  await page.getByRole('button',{name:'Environments',exact:true}).click();
  if(cloud.available){await page.getByLabel('Pairing code',{exact:true}).fill('nuttype1:bad');await page.getByRole('button',{name:'Pair',exact:true}).click();await page.locator('#notice.error').filter({hasText:'not a NutType pairing code'}).waitFor();}
  else await page.getByText('Unavailable: this computer has no system keychain').waitFor();
  await page.getByRole('button',{name:'Settings',exact:true}).click();await page.getByText('Advanced',{exact:true}).click();await page.getByLabel('Speech server',{exact:true}).waitFor();await page.getByRole('button',{name:'Home',exact:true}).click();
  // Speech models card: catalog listed, search, badges and sort (no download in CI).
  await page.getByRole('button',{name:'Settings',exact:true}).click();await page.locator('#models-body .model-row').first().waitFor();
  await page.getByLabel('Search models').fill('parakeet unified');
  const modelRow=page.locator('.model-row',{hasText:'Parakeet Unified English 0.6B'});await modelRow.waitFor();
  assert.match(await modelRow.innerText(),/Recommended/);assert.equal(await page.locator('.model-row').count(),1);
  assert.ok(await modelRow.getByRole('button',{name:/^Download/}).isVisible());
  await page.getByLabel('Search models').fill('');await page.getByLabel('Sort models').selectOption('size');
  assert.ok(await page.locator('.model-row').count()>5);
  // Recommended comes first; the list scrolls inside its own box, so the page stays short.
  await page.getByLabel('Sort models').selectOption('recommended');assert.match(await page.locator('.model-row').first().innerText(),/Recommended/);
  assert.ok(await page.evaluate(()=>{const list=document.querySelector('#model-list');return list.scrollHeight>list.clientHeight&&document.documentElement.scrollHeight<4500;}));
  // Refresh: a failure keeps the list; a new index replaces it in place, and models it adds are named.
  {const source=JSON.parse(fs.readFileSync('node_modules/@handy-computer/models/catalog.json','utf8')),listFile=path.join(directory,'test-model-list.json'),refreshList=page.getByRole('button',{name:'Refresh model list'});
    const canary=()=>page.evaluate(()=>window.nuttype.call('models-catalog').then(c=>[c.models.length,c.models.some(m=>m.name==='Canary 180M Flash')])),[total]=await canary();
    await refreshList.click();await page.locator('#notice.error').waitFor();assert.deepEqual(await canary(),[total,true]);
    fs.writeFileSync(listFile,JSON.stringify({...source,models:source.models.filter(model=>model.name!=='Canary 180M Flash')}));
    await refreshList.click();await page.locator('#notice',{hasText:'Model list refreshed. No new models.'}).waitFor();assert.deepEqual(await canary(),[total-1,false]);
    fs.writeFileSync(listFile,JSON.stringify(source));await refreshList.click();await page.locator('#notice',{hasText:'Model list refreshed. New: Canary 180M Flash.'}).waitFor();assert.deepEqual(await canary(),[total,true]);}
  // A save elsewhere keeps the list where it was scrolled and the search field focused.
  await page.evaluate(()=>{document.querySelector('#model-list').scrollTop=300;document.querySelector('#model-search').focus();});await page.evaluate(()=>window.nuttype.call('settings',{settings:{context:false}}));await page.waitForTimeout(300);
  assert.deepEqual(await page.evaluate(()=>[document.querySelector('#model-list').scrollTop,document.activeElement.id]),[300,'model-search']);await page.evaluate(()=>window.nuttype.call('settings',{settings:{context:true}}));
  // Use existing names what is wrong with a pasted path; nothing is copied.
  for(const [text,message] of [[path.join(directory,'nowhere'),'Nothing was found at that path.'],[directory,'No new model from this list was found there.']]){await page.getByLabel('Model file or folder path').fill(text);await page.getByRole('button',{name:'Use existing',exact:true}).click();await page.locator('#notice.error',{hasText:message}).waitFor();}
  // A download (held open by the test fetcher) shows Cancel from main's state. While it runs another model and
  // language are saved; Cancel ends the download and leaves both. No field on this page holds the speech model.
  await page.getByRole('button',{name:'Settings',exact:true}).click();await page.locator('#models-body .model-row').first().waitFor();
  assert.equal(await page.locator('#modelPath').count(),0);
  await page.getByLabel('Dictation language').selectOption('de');await untilSaved('language','de');
  await page.getByLabel('Search models').fill('Canary 180M');
  const canaryRow=page.locator('.model-row',{hasText:'Canary 180M Flash'}),canaryId='handy-computer/canary-180m-flash-gguf';
  await canaryRow.getByRole('button',{name:/^Download/}).click();await canaryRow.getByRole('button',{name:'Cancel'}).waitFor();
  const otherModel=path.join(directory,'other.gguf');fs.writeFileSync(otherModel,'');
  await page.evaluate(modelPath=>window.nuttype.call('settings',{settings:{modelPath}}),otherModel);
  // The card follows main's state: a model saved elsewhere shows as current without leaving the page.
  await page.locator('#models-body').getByText('other.gguf',{exact:true}).waitFor();
  await canaryRow.getByRole('button',{name:'Cancel'}).click();
  await canaryRow.getByRole('button',{name:/^Download/}).waitFor({timeout:30000});
  assert.equal(await page.getByLabel('Dictation language').inputValue(),'de');
  assert.equal((await page.evaluate(()=>window.nuttype.call('state'))).settings.modelPath,otherModel);
  // A saved model that later disappears does not block saving other settings; model-use-file refuses non-model paths.
  const upperModel=path.join(directory,'Upper.GGUF');fs.writeFileSync(upperModel,'');
  await page.evaluate(modelPath=>window.nuttype.call('settings',{settings:{modelPath}}),upperModel);fs.rmSync(upperModel);
  await page.evaluate(()=>window.nuttype.call('settings',{settings:{theme:'light'}}));
  const folderNamedModel=path.join(directory,'folder.gguf'),textFile=path.join(directory,'notes.txt');fs.mkdirSync(folderNamedModel,{recursive:true});fs.writeFileSync(textFile,'x');
  // Links are never followed; NutType's own model folder is chosen from its rows.
  const realModels=path.join(directory,'real-models'),linkedModels=path.join(directory,'linked-models');fs.mkdirSync(realModels,{recursive:true});fs.writeFileSync(path.join(realModels,'linked.gguf'),'');fs.symlinkSync(realModels,linkedModels,'junction');
  assert.match(await page.evaluate(path=>window.nuttype.call('model-use-file',{path}).then(()=>'ok',error=>error.message),path.join(linkedModels,'linked.gguf')),/not a link/);
  fs.mkdirSync(path.join(directory,'speech-models'),{recursive:true});fs.writeFileSync(path.join(directory,'speech-models','mine.gguf'),'');
  assert.match(await page.evaluate(path=>window.nuttype.call('model-use-file',{path}).then(()=>'ok',error=>error.message),path.join(directory,'speech-models','mine.gguf')),/use its row/);
  for(const bad of [folderNamedModel,textFile])assert.match(await page.evaluate(path=>window.nuttype.call('model-use-file',{path}).then(()=>'ok',error=>error.message),bad),/existing GGUF/);
  await page.evaluate(modelPath=>window.nuttype.call('settings',{settings:{modelPath}}),otherModel);
  // Started before a window reload: Settings reopened shows Cancel from main's state; a Cancel naming another model
  // does nothing; the row's Cancel ends it and the card returns to Download.
  await canaryRow.getByRole('button',{name:/^Download/}).click();await canaryRow.getByRole('button',{name:'Cancel'}).waitFor();
  await page.reload();await page.getByRole('button',{name:'Settings',exact:true}).click();
  await page.getByLabel('Search models').fill('Canary 180M');await canaryRow.getByRole('button',{name:'Cancel'}).waitFor();
  await page.evaluate(()=>window.nuttype.call('model-cancel',{id:'handy-computer/whisper-tiny-gguf'}));
  assert.equal((await page.evaluate(()=>window.nuttype.call('models-catalog'))).downloading,canaryId);
  await canaryRow.getByRole('button',{name:'Cancel'}).click();
  await canaryRow.getByRole('button',{name:/^Download/}).waitFor({timeout:30000});
  assert.equal((await page.evaluate(()=>window.nuttype.call('models-catalog'))).downloading,undefined);
  // An active download stays visible whatever the language filter: a Russian-only model with the English list.
  const gigaId='handy-computer/gigaam-v3-ctc-gguf';
  await page.evaluate(id=>{window.nuttype.call('model-download',{id}).catch(()=>{});return true;},gigaId);
  await page.waitForFunction(id=>window.nuttype.call('models-catalog').then(c=>c.downloading===id),gigaId);
  await page.reload();await page.getByRole('button',{name:'Settings',exact:true}).click();await page.getByLabel('Model language').selectOption('en');
  const gigaRow=page.locator(`.model-row[data-model="${gigaId}"]`);await gigaRow.getByRole('button',{name:'Cancel'}).waitFor();
  await gigaRow.getByRole('button',{name:'Cancel'}).click();await gigaRow.waitFor({state:'detached',timeout:30000});
  await page.getByRole('button',{name:'Home',exact:true}).click();
  const toHub=value=>instance.evaluate(({BrowserWindow},value)=>BrowserWindow.getAllWindows().find(window=>window.webContents.getURL().endsWith('/index.html')).webContents.send('nuttype:status',value),value);
  const speakLabel=()=>page.locator('.speak-key').innerText();
  for(const [phase,label] of [['starting','Listening…'],['processing','Transcribing…'],['rewriting','Rewriting…'],['recording','Listening…'],['idle','Start dictating']]){await toHub({phase,message:''});await page.waitForFunction(phase=>document.body.dataset.phase===phase,phase);assert.equal((await speakLabel()).trim(),label);}
  // Microphone order and ten-second test with Chromium fake inputs: no live microphone, nothing written or sent.
  await page.getByRole('button',{name:'Settings',exact:true}).click();await page.locator('#mic-list li',{hasText:'System default'}).waitFor();
  const fakeInputs=await page.evaluate(async()=>(await navigator.mediaDevices.enumerateDevices()).filter(x=>x.kind==='audioinput'&&!['default','communications'].includes(x.deviceId)).map(x=>({id:x.deviceId,label:x.label})));
  assert.ok(fakeInputs.length>=1&&fakeInputs.every(x=>x.label));const fake=fakeInputs.at(-1);
  await page.getByLabel('Connected microphone to add').selectOption(fake.id);await page.getByRole('button',{name:'Add microphone',exact:true}).click();
  await page.locator('#mic-list li',{hasText:fake.label}).filter({hasText:'First connected'}).waitFor();
  const gone={kind:'device',id:'unplugged-test-id',label:'Unplugged test mic'};
  for(const bad of [[{kind:'default'},{kind:'default'}],[gone,gone,{kind:'default'}],[{kind:'device',id:'x',label:'',extra:1},{kind:'default'}],'x'])
    assert.match(await page.evaluate(order=>window.nuttype.call('mic-priority',{order}).then(()=>'saved',error=>error.message),bad),/microphone|Microphone/);
  await page.evaluate(order=>window.nuttype.call('mic-priority',{order}),[gone,{kind:'device',id:fake.id,label:fake.label},{kind:'default'}]);
  assert.equal((await page.evaluate(()=>window.nuttype.call('state'))).settings.microphone,gone.id);
  await page.getByRole('button',{name:'Home',exact:true}).click();await page.getByRole('button',{name:'Settings',exact:true}).click();
  await page.locator('#mic-list li',{hasText:'Unplugged test mic'}).filter({hasText:'Not connected'}).waitFor();
  await page.locator('#mic-list li',{hasText:fake.label}).filter({hasText:'First connected'}).waitFor();
  await page.getByRole('button',{name:`Move ${fake.label} up`,exact:true}).click();await page.locator('#mic-list li').first().filter({hasText:fake.label}).waitFor();
  assert.equal(await page.evaluate(()=>document.activeElement?.getAttribute('aria-label')),`Move ${fake.label} down`);
  const micOrder=[{kind:'device',id:fake.id,label:fake.label},gone,{kind:'default'}];
  assert.deepEqual((await page.evaluate(()=>window.nuttype.call('state'))).microphones,micOrder);
  const historyBefore=(await page.evaluate(()=>window.nuttype.call('state'))).history.length,requestsBefore=stubRequests,audioFiles=()=>fs.existsSync(path.join(directory,'audio'))?fs.readdirSync(path.join(directory,'audio')).length:0,audioBefore=audioFiles();
  await page.evaluate(()=>{const media=navigator.mediaDevices,real=media.getUserMedia.bind(media);window.micStreams=[];media.getUserMedia=async constraints=>{const stream=await real(constraints);window.micStreams.push(stream);return stream;};});
  await page.getByRole('button',{name:'Record test',exact:true}).click();await page.getByText('Recording up to 10 seconds').waitFor();await page.waitForTimeout(1200);
  await page.waitForFunction(()=>document.querySelector('#mic-test-level').value>0);
  await page.locator('[data-action=mic-test-stop]').click();
  await page.locator('#mic-test-state',{hasText:`recorded with ${fake.label}`}).waitFor();
  assert.ok(await page.getByRole('button',{name:'Play test',exact:true}).isEnabled());
  await page.getByRole('button',{name:'Play test',exact:true}).click();await page.locator('#mic-test-state',{hasText:'Playback finished'}).waitFor({timeout:15000});
  assert.equal(await page.evaluate(()=>window.micStreams.every(stream=>stream.getTracks().every(track=>track.readyState==='ended'))),true);
  // Navigation releases a running test; dictation started during a test takes the microphone.
  await page.getByRole('button',{name:'Record test',exact:true}).click();await page.getByText('Recording up to 10 seconds').waitFor();
  await page.getByRole('button',{name:'Home',exact:true}).click();
  assert.equal(await page.evaluate(()=>window.micStreams.every(stream=>stream.getTracks().every(track=>track.readyState==='ended'))),true);
  const micModel=path.join(directory,'mic.gguf');fs.writeFileSync(micModel,'');await page.evaluate(modelPath=>window.nuttype.call('settings',{settings:{modelPath}}),micModel);
  await page.getByRole('button',{name:'Settings',exact:true}).click();await page.getByRole('button',{name:'Record test',exact:true}).click();await page.getByText('Recording up to 10 seconds').waitFor();
  await page.evaluate(()=>window.nuttype.call('record',{destination:'draft'}));await page.waitForFunction(()=>document.body.dataset.phase==='recording');
  await page.locator('#mic-test-state',{hasText:'Test cancelled.'}).waitFor();
  assert.equal(await page.locator('#status').innerText(),`Listening on ${fake.label}…`);
  assert.equal(await page.evaluate(()=>window.micStreams.filter(stream=>stream.getTracks().some(track=>track.readyState==='live')).length),1);
  await page.getByRole('button',{name:'Record test',exact:true}).click();await page.locator('#notice',{hasText:'Finish dictation'}).waitFor();
  await page.evaluate(()=>window.nuttype.call('cancel'));await page.waitForFunction(()=>document.body.dataset.phase==='idle');
  assert.equal(audioFiles(),audioBefore);assert.equal(stubRequests,requestsBefore);
  assert.equal((await page.evaluate(()=>window.nuttype.call('state'))).history.length,historyBefore);
  // Blank retention never saves as 0 days (0 prunes every dictation): the setting keeps its value.
  {const before=await page.evaluate(()=>window.nuttype.call('state'));assert.ok(before.settings.historyDays>0);
    await page.getByRole('button',{name:'Settings',exact:true}).click();await page.getByLabel('History retention · days').fill('');await page.keyboard.press('Tab');
    await page.locator('#notice',{hasText:'History retention needs a whole number of days.'}).waitFor();
    const after=await page.evaluate(()=>window.nuttype.call('state'));assert.equal(after.history.length,before.history.length);assert.equal(after.settings.historyDays,before.settings.historyDays);}
  // Restore keeps this installation's microphone, also a legacy-only choice, even from an export that clears it.
  await page.evaluate(()=>window.nuttype.call('settings',{settings:{microphone:'legacy-test-id'}}));
  const restoreFile=path.join(directory,'restore.json');
  await instance.evaluate(({dialog},file)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:file});dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});dialog.showMessageBox=async()=>({response:1});},restoreFile);
  await page.evaluate(()=>window.nuttype.call('export',{includeContent:true}));assert.equal(JSON.parse(fs.readFileSync(restoreFile,'utf8')).settings.microphone,'');
  {const backup=JSON.parse(fs.readFileSync(restoreFile,'utf8'));backup.history.unshift({id:'old-dictation',createdAt:new Date(Date.now()-10*86400000).toISOString(),text:'Old words',raw:'Old words',duration:1});fs.writeFileSync(restoreFile,JSON.stringify(backup));}
  // Clean up with belongs to this installation too: the backup says This computer, the Off chosen since stays.
  assert.equal(JSON.parse(fs.readFileSync(restoreFile,'utf8')).cleanupWith,'local');await page.evaluate(()=>window.nuttype.call('cleanup-with',{kind:'off'}));
  const restoredData=await page.evaluate(()=>window.nuttype.call('import'));
  assert.equal(restoredData.cleanupWith,'off');await page.evaluate(()=>window.nuttype.call('cleanup-with',{kind:'local'}));
  assert.equal(restoredData.settings.microphone,'legacy-test-id');assert.deepEqual(restoredData.microphones,[{kind:'device',id:'legacy-test-id',label:''},{kind:'default'}]);
  await page.evaluate(order=>window.nuttype.call('mic-priority',{order}),micOrder);
  await page.reload();await page.waitForSelector('.speak-key');
  // Shorter retention that would delete dictations asks first: No keeps both, Yes deletes. One that deletes nothing never asks.
  {await page.getByRole('button',{name:'Settings',exact:true}).click();await page.evaluate(()=>{window.asked=[];window.confirm=message=>{window.asked.push(message);return window.answer;};window.answer=false;});
    const retention=page.getByLabel('History retention · days'),hasOld=async()=>(await page.evaluate(()=>window.nuttype.call('state'))).history.some(x=>x.id==='old-dictation');
    await retention.fill('20');await page.keyboard.press('Tab');await untilSaved('historyDays',20);assert.deepEqual(await page.evaluate(()=>window.asked),[]);
    await retention.fill('5');await page.keyboard.press('Tab');await page.waitForFunction(()=>window.asked.length);assert.deepEqual(await page.evaluate(()=>window.asked),['Delete 1 dictation older than 5 days now?']);assert.equal(await retention.inputValue(),'20');assert.equal((await saved()).historyDays,20);assert.equal(await hasOld(),true);
    await page.evaluate(()=>{window.answer=true;});await retention.fill('5');await page.keyboard.press('Tab');await untilSaved('historyDays',5);assert.equal(await hasOld(),false);
    await page.getByRole('button',{name:'Home',exact:true}).click();}
  const stubModel=path.join(directory,'stub.gguf');fs.writeFileSync(stubModel,'');await page.evaluate(modelPath=>window.nuttype.call('settings',{settings:{modelPath}}),stubModel);
  // Reload mid-recording loses the capture: main cancels it and the key works again.
  await page.locator('.speak-key').click();await page.waitForFunction(()=>document.body.dataset.phase==='recording');
  await page.reload();await page.waitForFunction(()=>document.body.dataset.phase==='idle');assert.equal((await speakLabel()).trim(),'Start dictating');assert.ok(await page.locator('.speak-key').isEnabled());
  // Mic that never opens leaves main in starting: it gives up after 10 s. That request failing late must not stop the retry's microphone.
  await page.evaluate(()=>{const media=navigator.mediaDevices,real=media.getUserMedia.bind(media);window.testMedia={real,streams:[]};media.getUserMedia=()=>new Promise((resolve,reject)=>{window.testMedia.reject=reject;});});
  await page.locator('.speak-key').click();await page.waitForFunction(()=>document.body.dataset.phase==='starting');
  await page.waitForFunction(()=>document.body.dataset.phase==='idle',null,{timeout:15000});assert.equal(await page.locator('#status').innerText(),'Microphone did not start. Try again.');
  await page.evaluate(()=>{navigator.mediaDevices.getUserMedia=async constraints=>{const stream=await window.testMedia.real(constraints);window.testMedia.streams.push(stream);return stream;};});
  await page.locator('.speak-key').click();await page.waitForFunction(()=>document.body.dataset.phase==='recording');
  assert.equal(await page.evaluate(async()=>{window.testMedia.reject(new Error('Late device failure.'));await new Promise(done=>setTimeout(done,300));return window.testMedia.streams[0].getAudioTracks()[0].readyState;}),'live');
  await page.evaluate(()=>window.nuttype.call('cancel'));await page.waitForFunction(()=>document.body.dataset.phase==='idle');await page.reload();await page.waitForSelector('.speak-key');
  // A dictation started anywhere uses the same window: waveform while it runs, pill again after.
  await page.evaluate(()=>window.nuttype.call('record',{destination:'draft'}));await barIs({shown:true,...(floatingAvailable?{width:48,height:168}:{width:168,height:48})});
  await page.evaluate(()=>window.nuttype.call('cancel'));await barIs(floatingAvailable?{shown:true,width:12}:{shown:false});await page.waitForFunction(()=>document.body.dataset.phase==='idle');
  // A bar hold released after a cancel and a new recording leaves the new recording alone.
  if(floatingAvailable){const call=(action,input)=>page.evaluate(([action,input])=>window.nuttype.call(action,input),[action,input]);
    await call('bar',{act:'press'});await page.waitForFunction(()=>document.body.dataset.phase==='recording');await call('cancel');await page.waitForFunction(()=>document.body.dataset.phase==='idle');
    await call('record',{destination:'draft'});await page.waitForFunction(()=>document.body.dataset.phase==='recording');
    await call('bar',{act:'release'});await page.waitForTimeout(500);assert.equal((await call('state')).status.phase,'recording');
    await call('cancel');await page.waitForFunction(()=>document.body.dataset.phase==='idle');}
  // Reload mid-transcription keeps the busy label; a speech server that never answers holds main in processing.
  await page.evaluate(speechServer=>window.nuttype.call('settings',{settings:{speechServer}}),stubUrl);await page.evaluate(token=>window.nuttype.call('speech-token',{token}),speechToken);
  await page.locator('.speak-key').click();await page.waitForFunction(()=>document.body.dataset.phase==='recording');await page.waitForTimeout(1500);await page.evaluate(()=>window.nuttype.call('stop'));
  await page.waitForFunction(()=>document.querySelector('#status').textContent==='Transcribing on speech server…');
  await page.reload();await page.waitForSelector('.speak-key');assert.equal((await speakLabel()).trim(),'Transcribing…');assert.ok(await page.locator('.speak-key').isDisabled());
  await page.evaluate(()=>window.nuttype.call('cancel'));await page.waitForFunction(()=>document.body.dataset.phase==='idle');assert.equal((await speakLabel()).trim(),'Start dictating');
  // Command mode shows Rewriting while the language model edits the last dictation.
  transcript='make it shorter';const take=async options=>{await page.evaluate(options=>window.nuttype.call('record',options),options);await page.waitForFunction(()=>document.body.dataset.phase==='recording');await page.waitForTimeout(1500);await page.evaluate(()=>window.nuttype.call('stop'));};
  await take({destination:'draft'});await page.waitForFunction(()=>document.body.dataset.phase==='idle');
  await page.evaluate(llmUrl=>window.nuttype.call('settings',{settings:{llmUrl,llmModel:'stub'}}),stubUrl);
  await take({destination:'draft',mode:'command'});await page.waitForFunction(()=>document.body.dataset.phase==='rewriting');
  assert.equal((await speakLabel()).trim(),'Rewriting…');assert.equal(await page.locator('#status').innerText(),'Applying your edit…');
  await page.evaluate(()=>window.nuttype.call('cancel'));await page.waitForFunction(()=>document.body.dataset.phase==='idle');
  await page.evaluate(()=>window.nuttype.call('settings',{settings:{modelPath:'',speechServer:'',llmUrl:'',llmModel:''}}));
  const snapshot=await page.evaluate(()=>window.nuttype.call('state'));assert.equal(snapshot.dictionary[0].word,'NutType');assert.equal(snapshot.snippets[0].expansion,'Local model demo.');assert.equal(snapshot.notes[0].title,'A real note');assert.ok(!snapshot.notes[0].content.includes('onerror'));assert.ok(!snapshot.notes[0].content.includes('<script'));
  assert.equal(snapshot.calendar[0].title,'Calendar QA meeting');assert.deepEqual(errors,[]);
  const overlay=instance.windows().find(window=>window.url().endsWith('/overlay.html'));assert.ok(overlay);
  await instance.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(window=>window.webContents.getURL().endsWith('/overlay.html')).webContents.send('nuttype:result',{text:'Prior synthetic words',warning:'Target unavailable.'}));
  await overlay.waitForFunction(()=>!document.querySelector('#copy').hidden);
  await instance.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(window=>window.webContents.getURL().endsWith('/overlay.html')).webContents.send('nuttype:result',{warning:'New recording needs recovery.'}));
  await overlay.waitForFunction(()=>document.querySelector('#copy').hidden);
  const toOverlay=(channel,value)=>instance.evaluate(({BrowserWindow},[channel,value])=>BrowserWindow.getAllWindows().find(window=>window.webContents.getURL().endsWith('/overlay.html')).webContents.send(channel,value),[channel,value]);
  await toOverlay('nuttype:status',{phase:'recording',message:'Listening…'});await toOverlay('nuttype:level',0.7);
  await overlay.waitForFunction(()=>document.querySelector('#state').textContent==='Listening…'&&document.querySelector('#message').textContent===''&&document.querySelector('#wave').lastElementChild.style.transform.includes('0.7'));
  await toOverlay('nuttype:status',{phase:'processing',message:'Finishing recording…'});
  await overlay.waitForFunction(()=>document.querySelector('#message').textContent==='Finishing recording…'&&document.querySelector('#wave').lastElementChild.style.transform.includes('0.14'));
  await toOverlay('nuttype:status',{phase:'rewriting',message:'Applying your edit…'});
  await overlay.waitForFunction(()=>document.querySelector('#state').textContent==='Rewriting…'&&document.querySelector('#message').textContent==='Applying your edit…');
  // Stop using survives a restart even with a discoverable model on disk (auto-selection only on the very first start).
  fs.mkdirSync(path.join(directory,'models'),{recursive:true});fs.writeFileSync(path.join(directory,'models','parakeet-test.gguf'),'');
  await page.evaluate(()=>window.nuttype.call('model-stop-using',{}));
  await instance.close();instance=await launch();const restarted=await electronHub(instance);
  assert.equal((await restarted.evaluate(()=>window.nuttype.call('state'))).settings.modelPath,'');
  const restored=await restarted.evaluate(()=>window.nuttype.call('state'));assert.deepEqual(restored.microphones,micOrder);assert.equal(restored.settings.microphone,micOrder[0].id);assert.equal(restored.dictionary[0].word,'NutType');assert.equal(restored.notes[0].title,'A real note');assert.equal(restored.calendar[0].title,'Calendar QA meeting');
  fs.mkdirSync('artifacts',{recursive:true});await restarted.screenshot({path:'artifacts/desktop-home.png'});console.log('Electron desktop flows pass: vocabulary, snippets, note images/version restore, sanitization, ICS import and actual restart persistence.');
}finally{
  // Quit is refused while work is active, and a failed assert can leave a recording: cancel first, then kill the whole tree if quit still hangs.
  stub.closeAllConnections();stub.close();const child=instance.process();
  const quit=async()=>{await instance.windows().find(window=>window.url().endsWith('/index.html'))?.evaluate(()=>window.nuttype.call('cancel')).catch(()=>{});await instance.close().catch(()=>{});};
  let timer;await Promise.race([quit(),new Promise(done=>{timer=setTimeout(done,10000);})]);clearTimeout(timer);
  if(child.exitCode===null&&child.signalCode===null){if(process.platform==='win32')spawnSync('taskkill',['/PID',String(child.pid),'/T','/F']);else child.kill('SIGKILL');}
}
