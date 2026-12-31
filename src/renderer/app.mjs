import { beginCapture, endCapture, startMicTest, finishMicTest, cancelMicTest, playMicTest } from './capture.mjs';
import { pickMicrophone } from '../core/microphones.mjs';
import { meetingControl } from './meeting-control.mjs';
import { rowState, latestOnly, newestChoice } from './model-row.mjs';
import { modifierOf, keyOf, accelerator } from './shortcut.mjs';
const api=window.nuttype,$=id=>document.getElementById(id);
const icons={home:'M4 11l8-7 8 7v9h-5v-6H9v6H4z',history:'M12 7v5l3 2M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9z',dictionary:'M5 5a2 2 0 0 1 2-2h11v15H7a2 2 0 0 0-2 2zM5 20a2 2 0 0 0 2 1h11',snippets:'M9 8l-4 4 4 4M15 8l4 4-4 4',styles:'M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4',transforms:'M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M18 6l-2.5 2.5M8.5 15.5L6 18',scratchpad:'M4 20h4L19 9l-4-4L4 16zM14 6l4 4',meetings:'M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM3 20a6 6 0 0 1 12 0M16 5.5a3 3 0 0 1 0 5.5M17 14a5 5 0 0 1 4 6',insights:'M5 20v-9M12 20V4M19 20v-6',environments:'M3 5h18v11H3zM8 20h8M12 16v4',sharing:'M8 3h8a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM11 18h2',settings:'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 13.5l1.6 1.2-2 3.4-1.9-.7a7 7 0 0 1-2.1 1.2L14.7 21h-4l-.3-2.4a7 7 0 0 1-2.1-1.2l-1.9.7-2-3.4 1.6-1.2a7 7 0 0 1 0-3L4.4 9.3l2-3.4 1.9.7a7 7 0 0 1 2.1-1.2L10.7 3h4l.3 2.4a7 7 0 0 1 2.1 1.2l1.9-.7 2 3.4-1.6 1.2a7 7 0 0 1 0 3z'};
const icon=id=>`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${icons[id]}"/></svg>`;
const groups=[['Write',[['home','Home'],['history','History'],['scratchpad','Scratchpad']]],['Vocabulary',[['dictionary','Dictionary'],['snippets','Snippets'],['styles','Style'],['transforms','Transforms']]],['Meetings',[['meetings','Meetings'],['insights','Insights']]],['Settings',[['settings','Settings']]],['Connections',[['environments','Environments'],['sharing','Sharing & access']]]];
const pages=groups.flatMap(([,items])=>items);
const titles={home:'Hold your shortcut and talk. Words go where your cursor is.',history:'Every dictation, original and cleaned. Stored on this computer.',dictionary:'Names and terms NutType should always spell your way.',snippets:'Say a short trigger and NutType writes the full text.',styles:'How much NutType edits, and how it sounds in each kind of app.',transforms:'Rewrite selected text with your local language model.',scratchpad:'Drafts and notes, saved on this computer as you type.',meetings:'Record, transcribe and summarise meetings on this computer.',insights:'How much you dictate, from history on this computer.',environments:'Where NutType turns your speech into text.',sharing:'Use your phone with the speech model on this computer.',settings:'Changes save as you make them.'};
let state,page='home',practiceDraft='',selectedNote='',noteTabs=[],saveTimer,entryEdit,selectedMeeting='',meetingSeconds=0,meetingTimer,meetingSource='';
const html=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const date=value=>new Date(value).toLocaleString(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
const field=(label,name,value='',type='text',help='')=>`<div class="field"><label for="${name}">${label}</label>${type==='textarea'?`<textarea id="${name}" name="${name}">${html(value)}</textarea>`:`<input id="${name}" name="${name}" type="${type}" value="${html(value)}">`}${help?`<small>${help}</small>`:''}</div>`;
const button=(label,action,id='',extra='')=>`<button type="button" data-action="${action}" data-id="${html(id)}" ${extra}>${label}</button>`;
const empty=(title,text)=>`<div class="empty"><h2>${title}</h2><p>${text}</p></div>`;
const key=value=>`<kbd class="key">${html(value.replaceAll('Control','Ctrl').replaceAll('Super','Win'))}</kbd>`;
let noticeTimer;
function notice(message,error=false){
  $('notice').textContent=message;$('notice').hidden=!message;$('notice').classList.toggle('error',error);
  // Settings: the notice floats over the page, so a finished one leaves by itself. Errors and running work stay.
  clearTimeout(noticeTimer);if(page==='settings'&&message&&!error&&!message.endsWith('…'))noticeTimer=setTimeout(()=>notice(''),6000);
}
function ask(message,value=''){
  return new Promise(resolve=>{
    const modal=document.createElement('dialog');modal.innerHTML=`<form method="dialog"><h2>${html(message)}</h2><input aria-label="${html(message)}" value="${html(value)}"><div class="actions"><button value="cancel">Cancel</button><button value="ok" class="primary">Continue</button></div></form>`;
    document.body.append(modal);modal.addEventListener('close',()=>{const result=modal.returnValue==='ok'?modal.querySelector('input').value:null;modal.remove();resolve(result);},{once:true});modal.showModal();modal.querySelector('input').focus();
  });
}
// Speech models card: catalog from main, filtered and sorted here. Grades and speeds are Handy's reference numbers.
let modelCatalog,modelQuery='',modelLanguage='',modelSort='recommended';const modelProgress={};
const megabytes=bytes=>`${Math.round(bytes/1048576)} MB`;
// main is the source of truth for a running download; only the newest catalog reply is used (an older reply can
// arrive late and must not hide a newer download's Cancel).
const newestCatalog=latestOnly(()=>call('models-catalog'));
async function loadModels(){const catalog=await newestCatalog();if(!catalog)return;modelCatalog=catalog;for(const id of Object.keys(modelProgress))if(id!==modelCatalog.downloading)delete modelProgress[id];drawModels();}
// After a model action: new state and catalog without rebuilding the Settings page (text being typed stays).
async function afterModelChange(){await refresh(false);await loadModels();}
function modelLanguageNow(){const c=modelCatalog;return modelLanguage||(c.language&&c.language!=='auto'?c.language.split('-')[0]:'en');}
const languageNames=new Intl.DisplayNames(['en'],{type:'language'});
const languageName=code=>{try{return languageNames.of(code)??code;}catch{return code;}};
// Redraws only real changes, and keeps scroll and focus: a save elsewhere on the page must not move the list or swallow a click.
function redraw(box,content){
  if(box.drawn===content)return;
  const top=box.scrollTop,active=box.contains(document.activeElement)?document.activeElement:null,{action,id}=active?.dataset??{},row=active?.closest('[data-model]')?.dataset.model;
  box.innerHTML=box.drawn=content;box.scrollTop=top;
  if(!active)return;
  const rowNow=row&&[...box.querySelectorAll('[data-model]')].find(node=>node.dataset.model===row);
  const same=active.id?$(active.id):[...box.querySelectorAll('[data-action]')].find(node=>node.dataset.action===action&&node.dataset.id===id);
  (same??rowNow?.querySelector('button'))?.focus({preventScroll:true});
}
function drawModels(){
  const box=$('models-body');if(!box||!modelCatalog)return;
  const c=modelCatalog,codes=[...new Set(c.models.flatMap(model=>model.languages))].sort((a,b)=>languageName(a).localeCompare(languageName(b))),language=modelLanguageNow();
  if(!$('model-list')){
    box.innerHTML=`<div id="model-current"></div><div class="t3-sub"><div class="toolbar model-tools"><input id="model-search" type="search" placeholder="Search models" aria-label="Search models" value="${html(modelQuery)}"><select id="model-language" aria-label="Model language"></select><select id="model-sort" aria-label="Sort models">${[['recommended','Recommended'],['accuracy','Accuracy'],['speed','Speed'],['size','Size']].map(([value,label])=>`<option value="${value}">${label}</option>`).join('')}</select>${button('↻','models-refresh','','class="icon" aria-label="Refresh model list" title="Refresh model list"')}</div><ul id="model-list" class="model-list" aria-label="Speech models"></ul><p class="hint">Grades and seconds per 30 s use Handy's reference hardware, not this computer. Downloads come from Hugging Face and are checked before use.</p><div class="toolbar model-tools"><input id="existing-model" placeholder="Already downloaded? Paste the model file or folder path" aria-label="Model file or folder path">${button('Use existing','model-use-existing')}</div></div><div id="model-files"></div>`;
    $('model-sort').value=modelSort;
  }
  redraw($('model-language'),codes.map(code=>`<option value="${html(code)}">${html(languageName(code))}</option>`).join(''));$('model-language').value=language;
  const current=c.models.find(model=>model.selected),file=c.current.split(/[\\/]/).pop();
  redraw($('model-current'),(c.error?`<p class="error t3-sub" role="alert">${html(c.error)}</p>`:'')+row('Speech model',current?`<strong>${html(current.name)}</strong> · ${megabytes(current.size)} · ${current.damaged?'Damaged':'Ready'}`:file?`<strong>${html(file)}</strong>`:'None selected. Download one below to start dictating.',c.current&&!current?button('Stop using','model-stop-using'):''));
  redraw($('model-files'),row('Other model file','Any other GGUF speech model on this computer.',`${state.models.length?`<select id="other-model" aria-label="Other model files on this computer">${state.models.map(model=>`<option value="${html(model.path)}">${html(model.name)}</option>`).join('')}</select>${button('Use this file','use-other-model')}`:''}${button('Browse…','browse-model','','aria-label="Browse for a model file"')}`));
  const spoken=$('language'),saved=state.settings.language;
  if(spoken){
    redraw(spoken,[['auto','Auto'],...codes.map(code=>[code,languageName(code)]),...(saved==='auto'||codes.includes(saved)?[]:[[saved,languageName(saved)]])].map(([value,label])=>`<option value="${html(value)}">${html(label)}</option>`).join(''));
    spoken.value=saved;
    const wrong=current&&saved!=='auto'&&!current.languages.includes(saved.split('-')[0]);
    $('language-note').textContent=wrong?`${current.name} does not support ${languageName(saved)}. Choose another model or language.`:'Auto lets the model detect the language.';$('language-note').classList.toggle('warning',!!wrong);
  }
  drawModelList();
}
function drawModelList(){
  const list=$('model-list');if(!list)return;
  const c=modelCatalog,language=modelLanguageNow(),tier=c.tier,roles=c.roles[tier]?.[language]??{};
  const role={};for(const [key,label] of [['recommended','Recommended'],['faster','Faster'],['accurate','More accurate']])if(roles[key])role[roles[key]]=label;
  const error=model=>model.benchmark.accuracy[language]?.errorPercent??Infinity,wait=model=>model.benchmark.secondsPer30s[tier]??Infinity;
  const rank=model=>{const at=[roles.recommended,roles.faster,roles.accurate].indexOf(model.id);return at<0?3:at;};
  const order={recommended:(a,b)=>rank(a)-rank(b)||error(a)-error(b),accuracy:(a,b)=>error(a)-error(b),speed:(a,b)=>wait(a)-wait(b),size:(a,b)=>a.size-b.size}[modelSort];
  const query=modelQuery.trim().toLowerCase();
  const models=c.models.filter(model=>(model.id===c.downloading||model.languages.includes(language)&&(!query||`${model.name} ${model.description}`.toLowerCase().includes(query)))).sort((a,b)=>(b.selected-a.selected)||(b.installed-a.installed)||order(a,b));
  redraw(list,models.map(model=>modelRow(model,language,tier,role[model.id])).join('')||'<li class="empty">No models match.</li>');
}
function modelRow(model,language,tier,role){
  const accuracy=model.benchmark.accuracy[language],seconds=model.benchmark.secondsPer30s[tier],progress=modelProgress[model.id],none=!modelCatalog.current;
  const actions={
    busy:()=>`<progress max="${model.size}" ${progress!==undefined?`value="${progress}"`:''} aria-label="Downloading ${html(model.name)}"></progress>${button('Cancel','model-cancel',model.id)}`,
    damaged:()=>`<span class="badge">Damaged</span>${model.selected?button('Stop using','model-stop-using',model.id):button('Delete','model-remove',model.id)}`,
    selected:()=>`<span class="badge ok">Selected</span>${button('Stop using','model-stop-using',model.id)}`,
    installed:()=>`${button('Use model','model-use',model.id)}${button('Delete','model-remove',model.id)}`,
    available:()=>`${model.t3?button("Use T3 Code's copy",'model-use-t3',model.id):''}${button(none?'Download and use':'Download','model-download',model.id,none&&role==='Recommended'?'class="primary"':'')}`,
  }[rowState(model,{downloading:modelCatalog.downloading})]();
  return `<li class="model-row" data-model="${html(model.id)}"><div class="model-text"><h4>${html(model.name)}${role?` <span class="badge">${role}</span>`:''}</h4><p>${html(model.description)}</p><p class="facts"><span>${html(languageName(language))}: ${accuracy?`<b>${html(accuracy.grade)}</b> (${accuracy.errorPercent}% error)`:'not measured'}</span><span>Speed: ${seconds!=null?`<b>${seconds.toFixed(2)} s</b> / 30 s`:'not measured'}</span><span>${model.languages.length} language${model.languages.length===1?'':'s'}</span><span>${megabytes(model.size)}</span><a href="${html(model.licenseUrl)}" data-action="open-license">${html(model.license)}</a></p></div><div class="toolbar">${actions}</div></li>`;
}
async function call(action,input){try{return await api.call(action,input);}catch(error){notice(error.message,true);throw error;}}
// Live status events win over a state snapshot that may be older.
const phase=()=>document.body.dataset.phase||state.status.phase;
async function refresh(renderPage=true){state=await call('state');$('local-label').textContent=state.cloudCleanup?`Cloud cleanup on (${state.cloudCleanup.company})`:state.cleanup?.kind==='computer'?`Cleanup on ${state.cleanup.pin.label}`:state.languageModel?.state==='offline'?'Language model offline':'Local models only';modelView();document.body.classList.toggle('dark',state.settings.theme==='dark'||state.settings.theme==='system'&&matchMedia('(prefers-color-scheme: dark)').matches);$('paste-latest').disabled=!state.canPaste||phase()!=='idle';$('undo-rewrite').disabled=!state.canUndo||phase()!=='idle';if(renderPage)render();}
function nav(){ $('nav').innerHTML=groups.map(([group,items])=>`<div role="group" aria-label="${group}"><div class="nav-group" aria-hidden="true">${group}</div>`+items.map(([id,label])=>`<button data-page="${id}" class="${page===id?'active':''}" ${page===id?'aria-current="page"':''} title="${label}"><span class="nav-symbol">${icon(id)}</span><span class="nav-label">${label}</span></button>`).join('')+'</div>').join(''); }
function render(){$('page').classList.remove('settings-like');cancelMicTest();micSample=undefined;micRun++;nav();$('page-title').textContent=pages.find(x=>x[0]===page)[1];$('record-top').hidden=page==='home';$('section-label').textContent=titles[page];({home,history,dictionary:()=>entries('dictionary'),snippets:()=>entries('snippets'),styles,transforms:()=>entries('transforms'),scratchpad,meetings,insights,environments,sharing,settings})[page]();if(page==='home'){$('practice').value=practiceDraft;$('practice').oninput=()=>{practiceDraft=$('practice').value;};}if(page==='meetings')meetingTools();if(page==='history')recoveryTools();}
function home(){
  const stats=state.insights;
  $('page').innerHTML=`<section class="speak" aria-label="Dictation"><div><button type="button" class="speak-key" data-action="record-draft" data-id="" ${phase()!=='idle'?'disabled':''}><span class="bars" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span><span class="idle">Start dictating</span><span class="busy">Listening…</span><span class="work">Transcribing…</span><span class="rewrite">Rewriting…</span></button><p class="speak-help">Or hold ${key(state.settings.dictationShortcut)} in any app. Double-tap it to keep listening.</p></div><div class="tally"><div><span class="stat">${stats.words.toLocaleString()}</span><span class="label">words spoken</span></div><div><span class="stat">${stats.savedMinutes}<small>min</small></span><span class="label">saved vs typing at 40 WPM</span></div><div><span class="stat">${stats.speed}<small>WPM</small></span><span class="label">your speaking pace</span></div></div></section><div class="card"><h2>Give your voice a little room</h2><p class="muted">Try “Hey team, let’s meet Friday at three.” Dictation appears here when you use this practice space.</p><textarea id="practice" aria-label="Practice dictation" placeholder="Your words arrive here…"></textarea><div class="actions">${button('Copy','copy-practice')}${button('Dictate here','record-draft','',`class="primary" ${phase()!=='idle'?'disabled':''}`)}</div></div><div class="links"><div class="row"><div class="row-text"><h3>Words only you would know</h3><p>Add names, products and pronunciations to your dictionary.</p></div>${button('Open dictionary','go-dictionary')}</div><div class="row"><div class="row-text"><h3>Make a little shortcut</h3><p>A spoken cue can insert your signature, a link, or a familiar reply.</p></div>${button('Create snippet','add-snippets')}</div></div>`;
}
function history(){
  $('page').innerHTML=`<div class="toolbar"><input id="search" type="search" placeholder="Search your dictations…" aria-label="Search history">${button('Export backup','export-content')}${button('Clear history','clear-history','','class="danger"')}</div><div id="history-list"></div>`;
  const rows=()=>{
    const query=$('search').value.toLowerCase();
    const items=state.history.filter(x=>`${x.text} ${x.raw} ${x.source}`.toLowerCase().includes(query));
    $('history-list').innerHTML=items.length?items.map(item=>`<article class="card"><div class="entry-meta"><span>${date(item.createdAt)}</span><span>${html(item.source)}</span><span>${Math.round(item.duration??0)} sec</span>${item.via||item.model?`<span>${html([item.via||'This computer',item.model].filter(Boolean).join(' · '))}</span>`:''}${item.raw!==item.text?'<span class="badge">Edited</span>':''}</div><div class="history-text">${html(item.text)}</div>${item.warning?`<p class="warning">${html(item.warning)}</p>`:''}<div class="actions">${item.audioFile?button('Play audio','play-audio',item.id):''}${button('Copy','copy-history',item.id)}${button(item.text===item.raw?'Redo cleanup':'Show original','raw-history',item.id)}${button('Learn correction','learn',item.id)}${button('Delete','delete-history',item.id,'class="danger"')}</div></article>`).join(''):empty('Your voice leaves a trail.','Completed dictations appear here. History stays on this device.');
  };$('search').oninput=rows;rows();
}
function entries(collection){
  const info={dictionary:['word','Your personal vocabulary','Names, technical terms and spellings that matter to you.'],snippets:['trigger','A few words go a long way.','Save a phrase, then speak its trigger to insert it.'],transforms:['name','Make words work for you.','Rewrite selected text using your local language model.']}[collection];
  $('page').innerHTML=`<div class="toolbar"><input id="search" type="search" placeholder="Search ${collection}…" aria-label="Search ${collection}">${button(`+ Add ${collection==='dictionary'?'word':collection==='snippets'?'snippet':'transform'}`,`add-${collection}`,'','class="primary"')}</div><div class="card"><p class="muted">${info[2]}</p><div id="entry-list"></div></div>${collection==='transforms'?`<div class="card"><h2>Try a transform</h2><textarea id="transform-source" aria-label="Source text" placeholder="Paste text to rewrite…"></textarea><div class="toolbar"><select id="test-transform" aria-label="Transform">${state.transforms.map(x=>`<option value="${x.id}">${html(x.name)}</option>`).join('')}</select>${button('Rewrite locally','test-transform','','class="primary"')}</div><div class="preview" id="transform-result" aria-live="polite"></div></div>`:''}`;
  const rows=()=>{const q=$('search').value.toLowerCase(),items=state[collection].filter(x=>JSON.stringify(x).toLowerCase().includes(q));$('entry-list').innerHTML=items.length?items.map(entry=>`<div class="row"><div class="row-text"><h3>${html(entry[info[0]])}</h3><p>${html(collection==='dictionary'?(entry.alias?`Pronounced: ${entry.alias}`:'Preferred spelling'):entry.expansion??entry.prompt)}</p></div><div class="row-actions">${button('Edit',`edit-${collection}`,entry.id)}${button('Delete',`delete-${collection}`,entry.id,'class="danger"')}</div></div>`).join(''):empty(info[1],'Add your first entry to make NutType yours.');};$('search').oninput=rows;rows();
}
function openEntry(collection,id){
  const item=state[collection].find(x=>x.id===id)??{};entryEdit={collection,id};$('dialog-title').textContent=`${id?'Edit':'Add'} ${collection==='dictionary'?'word':collection==='snippets'?'snippet':'transform'}`;
  $('entry-fields').innerHTML=collection==='dictionary'?field('Preferred spelling','word',item.word)+field('Recognized phrase / pronunciation','alias',item.alias,'text','Optional exact phrase NutType should replace.'):collection==='snippets'?field('Spoken trigger','trigger',item.trigger)+field('Exact expansion','expansion',item.expansion,'textarea'):field('Name','name',item.name)+field('Instructions','prompt',item.prompt,'textarea');
  $('entry-error').textContent='';$('editor-dialog').showModal();$('entry-fields').querySelector('input')?.focus();
}
function cloudCard(c){
  const status=!c.available?'Unavailable: this computer has no system keychain to protect the relay keys.':c.paired?`Paired with ${c.relay} as ${c.name||'this computer'}. ${c.selected?(state.route?.kind==='sconnect'?`On, but dictation goes to ${state.route.host} while it is chosen in Transcribe with.`:'In use for dictation.'):'Paused.'} ${c.signedIn?'Signed in.':'Signed out: use Sign in again.'}`:c.pending?`Pairing with ${c.relay} not finished. Paste the same code again.`:'Not paired.';
  const known=c.paired||c.pending;
  return `<div class="card"><h2>Cloud relay</h2><p class="muted">Reach your NutType relay host from anywhere, without Tailscale. Audio is sealed end to end: the relay passes only encrypted bytes. A Tailscale speech server in Settings becomes its fallback.</p><p id="cloud-status" role="status">${html(status)}</p>${c.available?`<div class="field"><label for="cloud-code">Pairing code</label><input id="cloud-code" type="password" autocomplete="off" spellcheck="false"><small>Create one with "node src/relay.mjs pair &lt;name&gt;" on the relay host. Pairing opens Google sign-in in your browser.</small></div><div class="toolbar">${button('Pair','cloud-pair')}${known?button('Sign in again','cloud-sign-in'):''}${c.paired?button(c.selected?'Pause cloud relay':'Use cloud relay','cloud-select'):''}${known?button('Forget','cloud-forget','','class="danger"'):''}</div>`:''}</div>`;
}
function styles(){
  const examples={formal:'Let’s meet tomorrow. I have a few ideas.',casual:'Let’s meet tomorrow, I have a few ideas','very casual':'let’s meet tomorrow, i have a few ideas',excited:'Let’s meet tomorrow! I have a few ideas!'};
  $('page').innerHTML=`<div class="card"><h2>How much should NutType edit?</h2><div class="field"><label for="cleanup">Auto Cleanup</label><select id="cleanup">${['none','light','medium','high'].map(level=>`<option ${state.settings.cleanup===level?'selected':''}>${level}</option>`).join('')}</select><small>None preserves raw speech. Light removes fillers and spoken punctuation. Semantic corrections and Medium/High need a local language model or cloud cleanup. A dictation under 5 seconds gets Light at most.</small></div></div><div class="card" id="cloud-cleanup"><h2>Cloud cleanup (optional)</h2><div id="cloud-cleanup-body" role="status"><p class="muted">Looking for Codex CLI and Claude Code…</p></div></div>${['personal','work','email','other'].map(category=>`<div class="card"><h2>${category[0].toUpperCase()+category.slice(1)}</h2><div class="grid ${category==='personal'?'':'two'}">${['formal','casual',...(category==='personal'?['very casual']:['excited'])].map(style=>`<button class="style-choice ${state.settings.styles[category]===style?'selected':''}" data-action="choose-style" data-category="${category}" data-id="${style}" aria-pressed="${state.settings.styles[category]===style}">${html(style)}<div class="style-example">${html(examples[style])}</div></button>`).join('')}</div></div>`).join('')}`;
  $('cleanup').onchange=async()=>{await call('settings',{settings:{cleanup:$('cleanup').value}});await refresh(false);};
  cloudCleanup();
}
// Cloud cleanup card: the Codex and the Claude Code sign-in route. Off by default; the main process asks for consent in a native dialog.
async function cloudCleanup(){
  let info;try{info=await api.call('cli-detect');}catch(error){info={error:error.message};}
  const body=$('cloud-cleanup-body');if(!body)return;
  const on=state.cloudCleanup;
  // One route: its program missing, without a version, blocked by managed settings, or its button.
  const route=(found,blocked,name,use,id,missing,sends)=>!found?`<p class="muted">${missing}</p>`
    :!found.version?`<p class="muted">${name} found, but it did not report its version. Cloud cleanup stays off.</p>`
    :blocked?`<p class="warning">${html(blocked)}. Cloud cleanup stays off.</p><div class="toolbar">${button(use,'cli-cleanup-on',id,'disabled')}</div>`
    :`<p class="muted">${sends}</p><div class="toolbar">${button(use,'cli-cleanup-on',id)}</div>`;
  // The route that is on comes first: a detection that fails must not hide its Turn off button.
  body.innerHTML=on?`<p>On: ${html(on.label)} (${html(on.modelLabel)}). Sends dictation text with your dictionary's spellings and the kind of app, never audio, to ${html(on.company)}. Phone dictation stays local.</p><div class="toolbar">${button('Turn off','cli-cleanup-off')}</div>`
    :info.error?`<p class="warning">${html(info.error)}</p>`
    :route(info.codex,info.blocked,'Codex CLI','Use Codex CLI (Luna, low)','codex','No Codex CLI found. Install Codex CLI and sign in with a personal ChatGPT plan to use Luna for cleanup.',"Sends each dictation's text, with your dictionary's spellings and the kind of app, to OpenAI through your Codex sign-in. Never audio, never text from other apps. Takes about 5-15 seconds per dictation. Off by default.")
      +route(info.claude,info.claudeBlocked,'Claude Code','Use Claude Code (Haiku 5.5)','claude','No Claude Code found. Install Claude Code and sign in with a personal Claude plan (Pro or Max) to use Haiku for cleanup.',"Sends each dictation's text, with your dictionary's spellings and the kind of app, to Anthropic through your Claude Code sign-in. Never audio, never text from other apps. Takes a few seconds per dictation. Off by default.");
}
export function sanitizeNote(content){
  const doc=new DOMParser().parseFromString(content,'text/html'),allowed=new Set(['P','DIV','BR','B','STRONG','I','EM','U','S','UL','OL','LI','BLOCKQUOTE','H1','H2','H3','CODE','PRE','A','IMG']);
  for(const el of [...doc.body.querySelectorAll('*')]){
    if(!allowed.has(el.tagName)){if(['SCRIPT','STYLE','IFRAME','OBJECT','SVG','MATH'].includes(el.tagName))el.remove();else el.replaceWith(...el.childNodes);continue;}
    const href=el.getAttribute('href'),src=el.getAttribute('src');for(const attr of [...el.attributes])el.removeAttribute(attr.name);
    if(el.tagName==='A'&&href&&/^(https?:|mailto:)/i.test(href))el.setAttribute('href',href);
    if(el.tagName==='IMG'){if(src&&/^data:image\/(png|jpeg|webp|gif);base64,/i.test(src)&&src.length<1_000_000)el.setAttribute('src',src);else el.remove();}
  }
  return doc.body.innerHTML;
}
async function saveNote(source='typed'){
  if(!$('note-editor'))return;
  clearTimeout(saveTimer);const content=sanitizeNote($('note-editor').innerHTML),title=$('note-title').value.slice(0,100);
  if(!content.replace(/<[^>]*>/g,'').trim()&&!content.includes('<img')&&!title.trim()&&!selectedNote)return;
  let note;try{note=await call('note-save',{id:selectedNote||undefined,content,title,source});}catch(error){if($('save-status'))$('save-status').textContent='Not saved. Retry, reduce note size, or copy your words.';throw error;}selectedNote=note.id;if(!noteTabs.includes(note.id)){if(noteTabs[0]==='draft')noteTabs[0]=note.id;else noteTabs.push(note.id);}await refresh(false);if($('save-status'))$('save-status').textContent='Saved on this device.';
}
function scratchpad(){
  const note=state.notes.find(x=>x.id===selectedNote);if(!noteTabs.length)noteTabs=['draft'];
  $('page').innerHTML=`<div class="note-layout"><div class="note-list"><div class="toolbar">${button('+ New note','new-note','','class="small"')}</div><input id="note-search" type="search" aria-label="Search notes" placeholder="Search notes…"><div id="note-list"></div></div><div><div class="tabs">${noteTabs.map(id=>`<button data-action="open-note" data-id="${id}" class="${(id===selectedNote||id==='draft'&&!selectedNote)?'active':''}">${html(state.notes.find(x=>x.id===id)?.title||'Untitled')} <span data-action="close-tab" data-id="${id}" aria-label="Close tab">×</span></button>`).join('')}${noteTabs.length<5?button('+','new-note','','aria-label="New tab"'):''}</div><input class="note-title" id="note-title" aria-label="Note title" placeholder="Untitled thought" value="${html(note?.title??'')}"><div class="editor-toolbar">${[['Bold','bold'],['Italic','italic'],['Underline','underline'],['• List','insertUnorderedList'],['1. List','insertOrderedList']].map(([label,cmd])=>button(label,'format',cmd)).join('')}${button('Image','note-image')}${button('Dictate','record-note')}${button('Versions','note-versions')}</div><div id="note-editor" class="editor" contenteditable="true" role="textbox" aria-label="Note content" aria-multiline="true" data-placeholder="A thought, a draft, a little something…">${sanitizeNote(note?.content??'')}</div><p id="save-status" class="muted">Changes save automatically on this device.</p><div class="actions">${button('Copy plain text','copy-note')}${button('Export text','export-note')}${button('Delete note','delete-notes',selectedNote,'class="danger"')}</div><div id="note-versions"></div></div></div>`;
  const list=()=>{const q=$('note-search').value.toLowerCase();$('note-list').innerHTML=state.notes.filter(x=>`${x.title} ${x.content}`.toLowerCase().includes(q)).map(x=>button(html(x.title||'Untitled'),'open-note',x.id)).join('');};$('note-search').oninput=list;list();
  $('note-title').oninput=$('note-editor').oninput=()=>{clearTimeout(saveTimer);$('save-status').textContent='Saving…';saveTimer=setTimeout(()=>saveNote().catch(()=>{}),500);};
  $('note-editor').addEventListener('paste',event=>{
    event.preventDefault();const content=event.clipboardData.getData('text/html');if(content)document.execCommand('insertHTML',false,sanitizeNote(content));else document.execCommand('insertText',false,event.clipboardData.getData('text/plain'));$('note-editor').dispatchEvent(new Event('input'));
  });
}
function insights(){
  const value=state.insights,max=Math.max(1,...value.daily.map(x=>x.words));
  $('page').innerHTML=`<div class="grid"><div class="card"><div class="label">Words</div><div class="stat">${value.words.toLocaleString()}</div></div><div class="card"><div class="label">Days in a row</div><div class="stat">${value.streak}</div></div><div class="card"><div class="label">Minutes saved · estimate</div><div class="stat">${value.savedMinutes}</div></div></div><div class="card"><h2>A little each day</h2><p class="muted">Words dictated over last seven days. Statistics use history saved on this device.</p><div class="meter-chart" role="img" aria-label="${html(value.daily.map(x=>`${x.date}: ${x.words} words`).join('; '))}">${value.daily.map(x=>`<div class="chart-day"><span>${x.words}</span><div class="chart-bar" data-height="${Math.round(x.words/max*90)}"></div><span>${new Date(x.date+'T12:00:00').toLocaleDateString(undefined,{weekday:'short'})}</span></div>`).join('')}</div></div><div class="card"><h2>Your own pace</h2><p>${value.speed} words per minute across ${Math.round(value.seconds/60)} recorded minutes.</p><p class="muted">Time saved assumes typing at 40 words per minute. Deleting history also removes its statistics.</p></div>`;
  document.querySelectorAll('[data-height]').forEach(el=>el.style.height=`${el.dataset.height}px`);
}
// T3 Code layout: sections of rows, title and description left, one control right. Classes apply only on .settings-like pages.
const row=(title,desc,control,forId='',extra='')=>`<div class="t3-row"${extra}><div class="t3-row-text">${forId?`<label class="t3-title" for="${forId}">${title}</label>`:`<h3 class="t3-title">${title}</h3>`}${desc?`<p>${desc}</p>`:''}</div><div class="t3-row-control">${control}</div></div>`;
const section=(title,body,hint='')=>`<section class="t3-section"><h2>${title}</h2>${hint}<div class="t3-card">${body}</div></section>`;
// data-setting fields save by themselves when changed (saveField).
const input=(id,value='',type='text',extra='')=>type==='textarea'?`<textarea id="${id}" data-setting="${id}" ${extra}>${html(value)}</textarea>`:`<input id="${id}" data-setting="${id}" type="${type}" value="${html(value)}" ${extra}>`;
// Shortcut fields are read-only: click, press the keys, and the new shortcut saves and binds at once.
const shortcutField=(id,value)=>`<input id="${id}" type="text" readonly class="shortcut-field" data-shortcut="${id}" value="${html(value)}" aria-describedby="shortcut-help">`;
let captureSeq=0;
function shortcutCapture(field){
  const id=++captureSeq,saved=field.value,held=new Set();let done=false;
  const pretty=value=>value.replaceAll('Control','Ctrl').replaceAll('Super','Win').replaceAll('+',' + ');
  const finish=async(value,problem)=>{if(done)return;done=true;field.removeEventListener('keydown',down,true);field.removeEventListener('keyup',up,true);field.removeEventListener('blur',stop);
    field.value=value??saved;field.classList.remove('capturing');if(problem)notice(problem,true);
    field.saving=true; // no new capture on this field until its save settles: a later save could land first
    try{if(value&&value!==saved){await call('settings',{settings:{[field.dataset.shortcut]:value},capture:id});state.settings[field.dataset.shortcut]=value;
        notice(`Shortcut saved: ${pretty(value)}.${state.platform==='linux'&&!state.liveShortcuts?' Restart NutType to use it.':''}`);}
      else await call('shortcut-capture',{on:false,id});}
    catch(error){field.value=saved;notice(error.message,true);await call('shortcut-capture',{on:false,id}).catch(()=>{});}
    finally{field.saving=false;}};
  // Esc always cancels. Any key that cannot be a shortcut cancels too, so nothing half-pressed is ever saved.
  const down=event=>{event.preventDefault();event.stopPropagation();if(event.repeat)return;
    if(event.code==='Escape'){finish();return;}
    const modifier=modifierOf(event.code);if(modifier){held.add(modifier);field.value=accelerator(held)??`${[...held].join('+')}+…`;return;}
    const key=keyOf(event.code,event.key);if(!key){finish(undefined,'Use letters, numbers, F1-F24 or Space. Nothing changed.');return;}
    const value=accelerator(held,key);finish(value??undefined,value?undefined:'Hold Ctrl, Alt or Win with the key. Nothing changed.');};
  // Modifier-only shortcut (such as Ctrl + Win): saved when the first held modifier is released.
  const up=event=>{event.preventDefault();event.stopPropagation();if(modifierOf(event.code)&&held.size){const value=accelerator(held);if(value)finish(value);else{held.clear();field.value='Press keys…';}}};
  const stop=()=>finish();
  field.classList.add('capturing');field.value='Press keys…';notice('');
  field.addEventListener('keydown',down,true);field.addEventListener('keyup',up,true);field.addEventListener('blur',stop);
  call('shortcut-capture',{on:true,id}).catch(error=>{notice(error.message,true);finish();});
}
const toggle=(id,on)=>`<input id="${id}" data-setting="${id}" type="checkbox" class="t3-toggle" ${on?'checked':''}>`;
// One queue: a new speech server is saved before the token typed after it.
let saving=Promise.resolve();
const queueSave=work=>saving=saving.then(work).catch(()=>{});
// Dictations a shorter retention deletes at once.
const expired=days=>state.history.filter(item=>days===0||Date.parse(item.createdAt)<Date.now()-days*86400000).length;
function saveField(field){
  const key=field.dataset.setting,undo=()=>{const saved=state.settings[key];if(field.type==='checkbox')field.checked=saved;else field.value=saved;};
  const server=$('speechServer')?.value.trim(); // the server a token is typed for: main refuses it for any other
  let value=field.type==='checkbox'?field.checked:key==='excludedApps'?field.value.split('\n').map(line=>line.trim()).filter(Boolean):field.value.trim();
  if(key==='historyDays'){
    // Blank or partial retention would become 0 days and prune history: refuse it before anything is saved.
    if(!/^\d+$/.test(value)){undo();notice('History retention needs a whole number of days.',true);return;}
    value=Number(value);
  }
  return queueSave(async()=>{
    // Counted when its turn comes, from main's current history: a dictation that landed during earlier saves counts too.
    if(key==='historyDays'){await refresh(false);const count=value<state.settings.historyDays?expired(value):0;
      if(count&&!confirm(`Delete ${count} dictation${count===1?'':'s'} older than ${value} days now?`)){undo();return;}}
    try{if(key==='speechToken'){if(!value)return;await call('speech-token',{token:value,server});}else await call('settings',{settings:{[key]:value}});}
    // A refused choice goes back; refused text stays, marked, so it can be corrected.
    catch(error){if(field.matches('select,[type=checkbox]'))undo();else field.setAttribute('aria-invalid','true');
      if(key==='speechToken'&&field.value.trim()===value)field.value=''; // masked, so pasted again rather than corrected; never kept for a later address
      throw error;}
    field.removeAttribute('aria-invalid');if($('notice').classList.contains('error'))notice('');
    if(key==='speechToken'){field.value='';notice('Speech server token saved.');}
    await refresh(false);speechView();if(key==='language')drawModels();if(key==='llmUrl')api.call('llm-status').catch(()=>{});
  });
}
// The route NutType uses now (main's routePlan, the same reading transcribe uses), as words.
const ROUTE_NAME={cloud:'Cloud relay',server:'Your speech server',local:'This computer'};
function routeText(r){
  if(!r)return 'This computer';
  const then={server:'your Tailscale speech server',local:'this computer'};
  if(r.kind==='sconnect')return `${r.host} (sconnect) · then this computer`;
  if(r.kind==='cloud')return `Cloud relay · then ${then[r.fallback]}${r.fallback==='server'?' · then this computer':''}`;
  if(r.kind==='server')return 'Your speech server · then this computer';
  return r.note?`This computer · ${r.note.replace(/\.$/,'').toLowerCase()}`:ROUTE_NAME.local;
}
const tokenHint=()=>state.speechTokenSet?'Saved for this server. Leave empty to keep.':'Paste the device token from that server.';
// Token hint, Forget button and route row follow main in place: text being typed and the open Advanced section stay.
function speechView(){if($('route-text'))$('route-text').textContent=routeText(state.route);if(!$('speech-token-hint'))return;$('speech-token-hint').textContent=tokenHint();redraw($('speech-token-forget'),state.speechTokenSet?button('Forget token','forget-speech-token'):'');}
// This computer's listener: off, loopback (own proxy, sconnect) or shared on the tailnet.
const relayText=()=>state.share?.on?(state.share.listening?'Speech model on this computer, shared with your tailnet.':`Speech model on this computer. Sharing with your tailnet is waiting: ${state.share.error||'starting'}.`):state.relayRunning?`Speech model on this computer. Relay on loopback port ${state.settings.relayPort}.`:'Speech model on this computer. Relay off.';
// Account row (Windows and Linux): built-in sconnect sign-in; only Windows links this computer too. Main pushes every state change.
function accountView(){
  const el=$('account-text'),a=state.sconnect;if(!el||!a)return;
  const go=(label,action)=>button(label,action,'','class="small"');
  const view={
    'signed-out':[a.note??(a.hosting?'Not signed in. Sign in downloads Cloudflare\'s tunnel program (about 40 MB) once.':'Not signed in. Sign in to transcribe on your other computers.'),go('Sign in','sconnect-sign-in')],
    downloading:['Downloading the tunnel program…',go('Cancel','sconnect-cancel')],
    'signing-in':[a.code?`Confirm code <b>${html(a.code)}</b> in your browser.`:'Starting sign-in…',(a.url?go('Open again','sconnect-open'):'')+go('Cancel','sconnect-cancel')],
    linking:['Linking this computer…',''],starting:['Connecting…',''],
    'signed-in':[`Signed in${state.route?.kind==='sconnect'?` · transcribing with ${html(state.route.host)}`:''}`,go('Sign out','sconnect-sign-out')],
    running:[`Signed in · ${html(a.label??'')}${state.route?.kind==='sconnect'?` · transcribing with ${html(state.route.host)}`:''}`,go('Sign out','sconnect-sign-out')],
    'signing-out':['Signing out…',''],
    error:[html(a.error??'Something went wrong.'),go(a.canSignIn?'Sign in':'Retry',a.canSignIn?'sconnect-sign-in':'sconnect-retry')+go('Sign out','sconnect-sign-out')],
  }[a.state]??['',''];
  const [text,actions]=a.configured?view:['This build has no sign-in.',''];
  el.innerHTML=a.state==='signed-out'&&a.note?html(text):text;$('account-actions').innerHTML=actions;
}
// Transcribe with chooser (Windows and Linux sign-in): no computer (named by the route then used, main's route.unpinned: this computer,
// the cloud relay or the speech server) or one of the account's other computers. The list loads when
// Settings opens and when sign-in starts; choosing a computer pins it only after NutType there answers (main probes first).
// Options are rebuilt only when they change, so a main update never closes an open list; the value follows the pin
// except while a choice is being checked.
let computers=null,computersSignedIn=false,choosing=false;
function chooserView(){
  const box=$('transcribe-with'),a=state.sconnect;if(!box||!a)return;
  const pin=a.pin,list=[...(computers??[]),...(pin&&!computers?.some(c=>c.id===pin.id)?[pin]:[])];
  const free=state.route?.unpinned??'local';
  const options=`<option value="">${free==='local'?ROUTE_NAME.local:`${ROUTE_NAME[free]} (no signed-in computer)`}</option>${list.map(c=>`<option value="${html(c.id)}">${html(c.label)}</option>`).join('')}`;
  if(box.dataset.options!==options){box.innerHTML=options;box.dataset.options=options;}
  if(!choosing)box.value=pin?.id??'';
  box.disabled=$('transcribe-with-refresh').disabled=!a.signedIn||choosing;
  $('transcribe-with-note').textContent=a.signedIn?a.pinNote??seenText(a):'Sign in under Environments, Account, to transcribe on your other computers.';
}
// What the chosen computer last answered (main's sconnect.seen): connected with its speech model, offline with the reason, or being checked.
function seenText(a){
  const k=a.seen,name=a.pin?.label;if(!k||!name)return '';
  if(k.state==='ok')return `Connected to ${name}.${k.model?` Speech model: ${k.model}.`:''}`;
  if(k.state==='offline')return k.checking?`Reconnecting to ${name}…`:`Offline: ${k.why} This computer transcribes until it answers.`;
  if(k.state==='error')return `Trouble with ${name}: ${k.why}`; // sign-in or pin trouble or a refusal, no outage
  return `Checking ${name}…`;
}
async function loadComputers(){
  computersSignedIn=!!state.sconnect?.signedIn;computers=null;chooserView();
  if(!$('transcribe-with')||!computersSignedIn)return;
  $('transcribe-with-note').textContent='Looking for your computers…';
  try{computers=await api.call('sconnect-computers');chooserView();}catch(error){chooserView();$('transcribe-with-note').textContent=error.message;}
  if(state.sconnect?.pin)api.call('sconnect-check').catch(()=>{}); // the note follows through main's change event
}
// Clean up with chooser: which language model cleans up dictations (main's state.cleanup). Off; this computer's language
// model when one is set (none set and nothing else chosen: main says Off); each of the account's other computers, asked when Settings opens (one that does not answer or has
// no language model cannot be chosen; the note says why); Codex and Claude Code when their sign-in can be used. The value follows main
// except while a choice is being checked: then it shows what was asked. The box stays usable during a check, so Off can be
// picked at any moment; main lets the newest choice decide, and an older one that it stopped ends here without a word.
let cleaners=null,codex=null,cleaning=false,cleanerRun=0,cleanerValue='';const cleanerChoice=newestChoice();
function cleanerView(){
  const box=$('cleanup-with'),c=state.cleanup;if(!box||!c)return;
  const pin=c.pin,list=[...(cleaners??[]),...(pin&&!cleaners?.some(x=>x.id===pin.id)?[pin]:[])],out=x=>['offline','error'].includes(x.state);
  const options=`<option value="off">Off</option>${c.local?`<option value="local">${ROUTE_NAME.local}${state.languageModel?.state==='offline'?' (offline)':''}</option>`:''}${list.map(x=>`<option value="computer:${html(x.id)}" ${out(x)&&x.id!==pin?.id?'disabled':''}>${html(x.label)}${out(x)?' (not available)':''}</option>`).join('')}${c.kind==='codex'||(codex?.codex?.version&&!codex.blocked)?'<option value="codex">Codex sign-in (OpenAI)</option>':''}${c.kind==='claude'||(codex?.claude?.version&&!codex.claudeBlocked)?'<option value="claude">Claude Code sign-in (Anthropic)</option>':''}`;
  if(box.dataset.options!==options){box.innerHTML=options;box.dataset.options=options;}
  box.value=cleaning?cleanerValue:c.kind==='computer'?`computer:${pin.id}`:c.kind;
  $('cleanup-with-refresh').disabled=cleaning;
  const k=c.seen,name=pin?.label;
  $('cleanup-with-note').textContent=c.pinNote??(c.kind==='computer'&&k
    ?k.state==='ok'?`Connected to ${name}.`:k.state==='offline'?k.checking?`Reconnecting to ${name}…`:`Offline: ${k.why} Dictation gets light cleanup until it answers.`:k.state==='error'?`Trouble with ${name}: ${k.why}`:`Checking ${name}…`
    :c.available&&!c.signedIn?'Sign in under Environments, Account, to use a language model on your other computers.'
    :list.filter(x=>out(x)&&x.id!==pin?.id).map(x=>x.why).join(' '));
}
async function loadCleaners(){
  const run=++cleanerRun;cleaners=null;cleanerView();if(!$('cleanup-with'))return;
  api.call('cli-detect').then(info=>{codex=info;cleanerView();}).catch(()=>{});
  if(!state.cleanup?.signedIn)return;
  $('cleanup-with-note').textContent='Asking your computers…';
  // No list: the chosen computer's own note stands (main asked it); without one, the reason the list failed.
  // A list that comes back after a sign-out or behind a newer round is dropped: it could offer the old account's computers.
  try{const list=await api.call('cleanup-computers');if(run!==cleanerRun||!state.cleanup?.signedIn)return;cleaners=list;cleanerView();}catch(error){if(run!==cleanerRun)return;await refresh(false);cleanerView();if(state.cleanup?.kind!=='computer'&&$('cleanup-with-note'))$('cleanup-with-note').textContent=error.message;}
}
async function chooseCleaner(value){
  const mine=cleanerChoice.ask(value);let asked=false,none=false;
  // The box shows the choice on its way, and stays usable: Off can be picked at any moment.
  const show=shown=>{cleaning=true;cleanerValue=shown;notice(shown.startsWith('computer:')?'Asking that computer for its language model…':'');cleanerView();};
  show(value);
  try{
    if(value==='codex'||value==='claude')none=!await api.call('cli-cleanup-on',{provider:value}); // main asks in its own dialog; Cancel leaves the choice as it was
    else if(value.startsWith('computer:')){await api.call('cleanup-with',{kind:'computer',id:value.slice(9)});asked=true;}
    else await api.call('cleanup-with',{kind:value});
  }catch(error){if(cleanerChoice.reports(mine))notice(error.message,true);}
  const reports=cleanerChoice.reports(mine),older=cleanerChoice.end(mine,none);
  if(!reports)return; // a newer choice was asked since: that one reports
  if(older!==undefined){show(older);return;} // Cancel with a computer still being asked: that one is on its way again, and shows
  cleaning=false;await refresh(false);cleanerView();
  if(asked&&cleanerChoice.reports(mine))notice(`Clean up with: ${state.cleanup?.pin?.label??'that computer'}.`); // ends the "Asking…" notice, which stays by itself
}
async function chooseComputer(id){
  const label=id?computers?.find(c=>c.id===id)?.label??'that computer':'';
  if(id)notice(`Checking NutType on ${label}…`);choosing=true;chooserView();
  let done=false;try{await call('sconnect-pin',{id});done=true;}catch{}finally{choosing=false;}
  await refresh(false);speechView();chooserView();accountView();
  if(done)notice(`Transcribe with: ${routeText(state.route)}.`); // the route now in use, as the row shows it
  if(done&&id)api.call('sconnect-check').catch(()=>{}); // its speech model, for the note
}
function environmentView(){accountView();if(!$('relay-text'))return;$('relay-text').textContent=relayText();$('relay-badge').textContent=state.relayRunning?'Relay on':'Relay off';}
// App updates: main owns the state; progress arrives as its own event so the Settings page is never rebuilt.
// Local language model row: what main last saw of the saved address (state.languageModel). Settings asks for a fresh check when it opens.
function modelView(){const box=$('llm-status'),m=state.languageModel;if(box)box.textContent=!m?'':m.state==='ok'?`Connected to ${m.host}.`:m.state==='offline'?`Offline: can't reach ${m.host}. Dictation gets light cleanup until it answers.`:'';}
// Update all: the account's other computers (fleet), each with the version it reports. fleetAsked: what each one answered
// to the last Update all. While an asked computer is not yet on its new version, the list is asked again every 10 s, for
// 15 minutes at most and only while Settings shows. A relay host goes back to its old version when the new one stops in
// its first 30 s (relay-launch.mjs): the questions go on for a minute after the new version first shows (seen).
let fleet=null,fleetAsked=[],fleetBusy=false,fleetUntil=0,fleetTimer=0,fleetRun=0;
const fleetAnswer=c=>fleetAsked.find(a=>a.id===c.id);
const fleetWaiting=c=>{const a=fleetAnswer(c);return !!a?.to&&!c.update?.error&&Date.now()<fleetUntil&&(c.version!==a.to||Date.now()<a.seen+60_000);};
// What the computers answered to a press of Update all. A wait from an earlier press stays, unless its computer now
// answers with a new update or a refusal: a host that restarts is not asked, and a host in its first minute on the new
// version answers "the latest release".
function fleetAnswers(asked){
  const waits=fleetAsked.filter(a=>!asked.some(n=>n.id===a.id&&(n.to||n.error))&&fleet?.some(c=>c.id===a.id&&fleetWaiting(c)));
  fleetAsked=[...asked.filter(n=>!waits.some(w=>w.id===n.id)),...waits];fleetUntil=Date.now()+900_000;
}
// fresh: the user asks anew (Settings opens, Check for updates). Refusals and "the latest release" from the last Update
// all end, so each row says what its computer says now; a wait goes on.
async function loadFleet(fresh){
  const run=++fleetRun;clearTimeout(fleetTimer);
  if(fresh===true)fleetAsked=fleetAsked.filter(a=>a.to);
  // Signed out: nothing of that account stays, whatever page shows.
  if(!state.sconnect?.signedIn){fleet=null;fleetAsked=[];updateView();return;}
  if(!$('update-body'))return;
  // A list that arrives behind a newer question is dropped. No answer now: the last list stays, and a wait goes on.
  try{const list=await api.call('update-computers');if(run!==fleetRun)return;fleet=list;}catch{if(run!==fleetRun)return;}
  for(const c of fleet??[]){const a=fleetAnswer(c);if(a?.to&&c.version===a.to)a.seen??=Date.now();}
  updateView();
  if(fleet?.some(fleetWaiting))fleetTimer=setTimeout(loadFleet,10_000);
}
function fleetText(c){
  const a=fleetAnswer(c);
  return a?.error?`<span class="error">${html(a.error)}</span>`
    :c.update?.error?`<span class="error">${html(c.update.error)}</span>`
    :c.update||(fleetWaiting(c)&&c.version!==a.to)?`Updating to NutType ${html(c.update?.to??a.to)}…`
    :c.state!=='ok'?html(c.why||'No answer.')
    :`${c.version?`NutType ${html(c.version)}`:'An older NutType'}${a?.state==='current'?', the latest release.':c.canUpdate?'.':'. It updates on that computer.'}`;
}
function updateView(){
  const box=$('update-body'),u=state.update;if(!box||!u)return;
  const status=!u.enabled?'Updates install from inside NutType only in the released Windows and Linux apps.'
    :u.busy?`Downloading NutType ${html(u.latest?.version)}…`
    :u.error?`<span class="error">${html(u.error)}</span>`
    :u.ready?`NutType ${html(u.latest?.version)} is downloaded and checked. Restart when you are ready; your data stays.`
    :u.checking?'Checking for updates…'
    :u.latest?`NutType ${html(u.latest.version)} is available (${megabytes(u.latest.size)}). Your data stays.`
    :'You have the latest version, as of the last check.';
  // Update all takes the place of Download update when another computer can update itself: one button for this app and those computers.
  const all=fleet?.some(c=>c.canUpdate)?button('Update all','update-all','',fleetBusy?'disabled':u.ready?'':'class="primary"'):'';
  const controls=u.busy?`<progress id="update-progress" max="${u.latest?.size??1}" value="0"></progress>${button('Cancel download','update-cancel')}`
    :u.ready?button('Restart to update','update-restart','',fleetBusy?'disabled':'class="primary"')+all // main refuses a restart while Update all still asks computers
    :all+(u.enabled?`${!all&&u.latest?button('Download update','update-download','','class="primary"'):''}${button('Check for updates','update-check','',u.checking?'disabled':'')}`:'');
  box.innerHTML=row(`NutType ${html(u.version)}`,`<span aria-live="polite">${status}</span>`,`<div class="toolbar">${controls}</div>`)
    +(fleet??[]).map(c=>row(html(c.label),`<span aria-live="polite">${fleetText(c)}</span>`,'')).join('');
}
function settings(){
  const s=state.settings,words=state.dictionary.length,chooser=state.sconnect?.available;
  const select=(id,options,value)=>`<select id="${id}" data-setting="${id}">${options.map(([v,l])=>`<option value="${html(v)}" ${v===value?'selected':''}>${html(l)}</option>`).join('')}</select>`;
  const shortcuts=[['dictationShortcut','Push to talk','Hold to talk. Double-tap to keep listening.'],['toggleShortcut','Hands-free toggle','Starts and stops hands-free dictation.'],['commandShortcut','Spoken edit command','Edit text by saying what to change.'],['polishShortcut','Polish selected text','Rewrite the selection with your style.'],['scratchpadShortcut','Scratchpad','Open the scratchpad.']];
  $('page').classList.add('settings-like');
  $('page').innerHTML=`${section('Transcription',
    row('Transcribe with',`Where your speech is turned into text. Now: <span id="route-text">${html(routeText(state.route))}</span>${chooser?'<span id="transcribe-with-note" class="note" aria-live="polite"></span>':'<span class="note">Change it with the speech server under Advanced, or the cloud relay in Environments.</span>'}`,chooser?`<select id="transcribe-with"></select>${button('↻','transcribe-with-refresh','','id="transcribe-with-refresh" class="icon" aria-label="Refresh list" title="Refresh list"')}`:'',chooser?'transcribe-with':'')+
    row('Dictation language','<span id="language-note">Auto lets the model detect the language.</span>',select('language',[[s.language,s.language==='auto'?'Auto':languageName(s.language)]],s.language),'language')+
    `<div id="models-body"><p class="t3-row muted">Loading models…</p></div>`+
    `<details class="t3-sub"><summary>Advanced</summary>`+
      row('Hardware','Auto uses the GPU when there is one.',select('backend',[['auto','Auto'],['cpu','CPU'],['vulkan','Vulkan GPU']],s.backend),'backend')+
      row('Model memory','<span id="model-info">Load the model now to see its languages and compute device.</span>',`${button('Load and inspect','load-model')}${button('Unload','unload-model')}`)+
      row('Speech server','A NutType relay on your private network, such as a bigger model on another machine. Public endpoints are rejected.',input('speechServer',s.speechServer,'url','class="wide" placeholder="https://"'),'speechServer')+
      row('Speech server token',`<span id="speech-token-hint">${tokenHint()}</span>`,`${input('speechToken','','password','autocomplete="off"')}<span id="speech-token-forget">${state.speechTokenSet?button('Forget token','forget-speech-token'):''}</span>`,'speechToken')+
      row('Speaker model','Optional Sortformer GGUF. Detects who spoke after a meeting.',`${input('diarizationModelPath',s.diarizationModelPath,'text','placeholder="None"')}${button('Browse…','browse-speaker-model','','aria-label="Browse speaker model"')}`,'diarizationModelPath')+
    `</details>`)}
  ${section('Microphone',
    row('Microphone order','NutType uses the first connected microphone in this list.','')+`<div class="t3-sub" id="mic-list"><p class="muted">Loading microphones…</p></div>`+
    row('Test microphone','<span id="mic-test-state" aria-live="polite">Record ten seconds and play it back. The audio stays on this computer.</span>',`<meter id="mic-test-level" min="0" max="1" value="0" aria-label="Test input level" hidden></meter>${button('Stop','mic-test-stop','','hidden')}${button('Play test','mic-test-play','','hidden')}${button('Cancel','mic-test-cancel','','hidden')}${button('Record test','mic-test')}`))}
  ${section('Shortcuts',shortcuts.map(([id,title,desc])=>row(title,desc,shortcutField(id,s[id]),id)).join(''),'<p id="shortcut-help" class="hint">Click a shortcut, then press the new keys. Esc cancels.</p>')}
  ${section('Vocabulary and cleanup',
    row('Your dictionary',`${words} ${words===1?'word':'words'}. Names and terms spelled your way.`,button('Open dictionary','go-dictionary'))+
    row('Cleanup level and cloud cleanup','How much NutType edits, per kind of app.',`<button type="button" data-page="styles">Open Style</button>`)+
    row('Apply after each dictation','A transform that runs on every dictation of 5 seconds or longer.',select('autoTransform',[['','Off'],...state.transforms.map(x=>[x.id,x.name])],s.autoTransform),'autoTransform')+
    row('Clean up with','Which language model cleans up a dictation of 5 seconds or longer. Another computer gets the dictation\'s text, your dictionary\'s spellings and the style for the kind of app (email, work, personal or other), never audio and never text from other apps.<span id="cleanup-with-note" class="note" aria-live="polite"></span>',`<select id="cleanup-with"></select>${button('↻','cleanup-with-refresh','','id="cleanup-with-refresh" class="icon" aria-label="Ask again" title="Ask again"')}`,'cleanup-with')+
    row('Local language model','For cleanup, spoken edits, transforms and meeting summaries. An OpenAI-compatible URL on your own machine or private network. Public endpoints are rejected.<span id="llm-status" class="note" aria-live="polite"></span>',input('llmUrl',s.llmUrl,'url','class="wide" placeholder="http://127.0.0.1:1234/v1"'),'llmUrl')+
    row('Model ID','<span id="llm-models">Find models asks the server above what it has loaded.</span>',`${input('llmModel',s.llmModel)}${button('Find models','find-models')}`,'llmModel'))}
  ${section('General',
    row('Theme','',select('theme',[['system','System'],['light','Light'],['dark','Dark']],s.theme),'theme')+
    row('Start NutType when I sign in','',toggle('startup',s.startup),'startup',' id="startup-row"')+
    row('Paste into target application','Off: the transcript waits in NutType until you paste it.',toggle('autoPaste',s.autoPaste),'autoPaste')+
    (state.floatingAvailable?row('Show dictation bar at all times','A thin bar on the screen edge. Hover it to dictate, record a meeting or open the scratchpad. Drag it to the bottom, left or right edge. When off, it shows only while you dictate.',`<input id="floatingButton" type="checkbox" class="t3-toggle" ${state.floatingButton?'checked':''}>`,'floatingButton'):'')+
    (state.platform==='linux'?row('Desktop keyboard input','Needed on Linux to type into other apps.',button('Allow desktop keyboard input','linux-input')):''))}
  ${section('Privacy',
    row('History retention · days','0 disables history. Meeting notes stay until deleted.',input('historyDays',s.historyDays,'number','class="short" min="0" step="1"'),'historyDays')+
    row('Keep dictation audio for playback','',toggle('retainAudio',s.retainAudio),'retainAudio')+
    row('Use nearby text for formatting','',toggle('context',s.context),'context')+
    row('Learn spellings from corrections','Needs nearby text. Learns conservative spelling changes, never automatic replacements.',toggle('learnCorrections',s.learnCorrections),'learnCorrections')+
    row('Excluded apps','One per line. NutType refuses dictation in matching app names or window titles.',input('excludedApps',s.excludedApps.join('\n'),'textarea','class="wide"'),'excludedApps'))}
  ${section('Updates',`<div id="update-body"></div>`)}
  ${section('Data',row('Your data travels with you','Backups exclude device tokens and audio files.',`${button('Export preferences','export')}${button('Export with notes/history','export-content')}${button('Restore backup','import')}`))}`;
  loadModels().catch(()=>{});drawMicrophones().catch(error=>notice(error.message,true));updateView();loadComputers();loadCleaners();loadFleet(true);modelView();api.call('llm-status').catch(()=>{});
  if(state.loginNote){const note=document.createElement('small');note.className='warning';note.textContent=state.loginNote;$('startup-row').querySelector('.t3-row-text').append(note);}
  for(const field of document.querySelectorAll('[data-shortcut]')){field.onclick=()=>{if(!field.classList.contains('capturing')&&!field.saving)shortcutCapture(field);};field.onkeydown=event=>{if(!event.repeat&&!event.ctrlKey&&!event.altKey&&!event.metaKey&&!event.shiftKey&&['Enter',' '].includes(event.key)&&!field.classList.contains('capturing')&&!field.saving){event.preventDefault();shortcutCapture(field);}};}
}
// Microphones card. Main stores the order; this view reorders it and runs the in-memory test.
// One owner for meeting Pause, Resume and Stop; buttons follow its phase.
const meeting=meetingControl({begin:beginCapture,end:endCapture,stop:()=>call('meeting-stop'),onChange:()=>{if(page==='meetings')render();}});
const meetingLive=()=>meeting.phase!=='idle'&&meeting.phase!=='paused';
const showRoute=route=>{if(route)notice(`Recording with ${route}.`);else if($('notice').textContent.startsWith('Recording with '))notice('');};
// micRun: a test result or playback end updates the view only while its run is current.
let micSample,micInputs=[],micRun=0;
const newestInputs=latestOnly(()=>navigator.mediaDevices.enumerateDevices());
const micName=entry=>entry.kind==='default'?'System default':micInputs.find(input=>input.deviceId===entry.id)?.label||entry.label||'Saved microphone';
async function drawMicrophones(focus){
  const devices=await newestInputs();if(!devices||!$('mic-list'))return;
  micInputs=devices.filter(device=>device.kind==='audioinput'&&device.deviceId!=='default');
  const order=state.microphones,first=order.indexOf(pickMicrophone(order,micInputs).entry);
  const present=entry=>entry.kind==='default'||micInputs.some(input=>input.deviceId===entry.id);
  const rows=order.map((entry,index)=>{const name=html(micName(entry)),move=(to,sign,off)=>button(sign,`mic-${to}`,String(index),`class="icon" aria-label="Move ${name} ${to}" title="Move ${to}" ${off?'disabled':''}`);return `<li><span class="mic-name">${name}</span>${index===first?'<span class="badge ok">First connected</span>':present(entry)?'':'<span class="muted">Not connected</span>'}<div class="toolbar">${move('up','↑',!index)}${move('down','↓',index===order.length-1)}${entry.kind==='device'?button('×','mic-remove',String(index),`class="icon" aria-label="Remove ${name}" title="Remove"`):''}</div></li>`;}).join('');
  const addable=micInputs.filter(input=>!order.some(entry=>entry.id===input.deviceId));
  $('mic-list').innerHTML=`<ol class="mic-order" aria-label="Microphone order">${rows}</ol>${addable.length?`<div class="toolbar model-tools"><select id="mic-add" aria-label="Connected microphone to add">${addable.map(input=>`<option value="${html(input.deviceId)}">${html(input.label||'Microphone')}</option>`).join('')}</select>${button('Add microphone','mic-add')}</div>`:''}`;
  if(focus){const at=`[data-id="${focus.index}"]`;(document.querySelector(`[data-action="${focus.action}"]${at}:not(:disabled)`)??document.querySelector(`[data-action^="mic-"]${at}:not(:disabled)`))?.focus();}
}
async function saveMicrophones(order,focus){state.microphones=await call('mic-priority',{order});await drawMicrophones(focus);}
function moveMicrophone(action,index){
  const order=[...state.microphones],next=action==='mic-up'?index-1:index+1;if(next<0||next>=order.length)return;
  [order[index],order[next]]=[order[next],order[index]];return saveMicrophones(order,{action,index:next});
}
// Added microphones go right above System default, so they win over it.
function addMicrophone(){
  const input=micInputs.find(item=>item.deviceId===$('mic-add')?.value);if(!input)return;
  const order=[...state.microphones];order.splice(order.findIndex(entry=>entry.kind==='default'),0,{kind:'device',id:input.deviceId,label:input.label.slice(0,200)});
  return saveMicrophones(order);
}
// Shows only the buttons that do something now; focus moves on when its button goes away.
function micTestView(mode,text){
  if(!$('mic-test-state'))return;$('mic-test-state').textContent=text;$('mic-test-level').hidden=mode!=='recording';if(mode!=='recording')$('mic-test-level').value=0;
  const active=document.activeElement?.dataset.action,controls=[['mic-test-stop',mode==='recording'],['mic-test-play',mode==='done'&&!!micSample],['mic-test-cancel',mode==='recording'||mode==='playing'],['mic-test',mode==='idle'||mode==='done']].map(([action,on])=>{const control=document.querySelector(`[data-action="${action}"]`);control.hidden=!on;return control;});
  if(active?.startsWith('mic-test')&&controls.find(control=>control.dataset.action===active).hidden)controls.find(control=>!control.hidden)?.focus();
}
async function micTest(){
  if(phase()!=='idle'||meetingLive())throw new Error('Finish dictation or the meeting first.');
  const run=++micRun;micSample=undefined;micTestView('recording','Recording up to 10 seconds… Speak now.');
  let sample;try{sample=await startMicTest({microphones:state.microphones,onLevel:level=>{if(run===micRun&&$('mic-test-level'))$('mic-test-level').value=level;}});}
  catch(error){if(run===micRun)micTestView('idle',error.message);throw error;}
  if(run!==micRun)return;
  if(!sample){micTestView('idle','Test cancelled.');return;}
  if(!sample.samples.length){micTestView('idle','No audio reached NutType. Try again.');return;}
  micSample=sample;const {label,mismatch}=sample.route;
  micTestView('done',`${(sample.samples.length/sample.sampleRate).toFixed(1)} s recorded${label?` with ${label}`:'. The system did not report which microphone it used'}.${mismatch?' That is not the microphone chosen from your order.':''} Play it back to check.`);
}
async function micPlay(){
  if(phase()!=='idle'||meetingLive())throw new Error('Finish dictation or the meeting first.');
  const sample=micSample,run=++micRun;if(!sample)return;micTestView('playing','Playing test…');
  await playMicTest(sample);if(run===micRun&&micSample===sample)micTestView('done','Playback finished. Navigating away discards the test.');
}
// Share card. Main owns sharing; the card only shows its state and asks for Share or Stop.
let shareAsk=0;
async function shareCard(){
  const body=$('share-body');if(!body)return;shareAsk++;
  const share=state.share??{},stop=button('Stop sharing','share-off'),keep='<p class="muted">Closing the window keeps sharing. Quit stops it. Turn on Start NutType when I sign in to keep sharing after a restart.</p>';
  const error=share.error?`<p class="warning">${html(share.error)}</p>`:'';
  if(share.pending){body.innerHTML=`<p class="muted">Starting…</p>${error}<div class="toolbar">${stop}</div>`;return;}
  if(share.on){body.innerHTML=(share.listening?`<p>Sharing at <b id="share-url">${html(share.url)}</b>. Enter this address and a pairing token on your phone.</p><div class="toolbar">${button('Copy address','copy-share-url')}${stop}</div>`:`<p>Sharing on, waiting: ${html(share.error||'starting')}</p><div class="toolbar">${stop}</div>`)+keep;return;}
  const asked=++shareAsk;
  let info;try{info=await api.call('share-detect');}catch(caught){info={reason:caught.message};}
  // A newer draw or a share that started meanwhile wins over this (older) detect reply.
  if(asked!==shareAsk||!$('share-body')||state.share?.on||state.share?.pending)return;
  $('share-body').innerHTML=`${error}${info.reason?`<p class="muted">${html(info.reason)}</p>`:`<p class="muted">Devices on your tailnet reach this computer at https://${html(info.host)}:${info.port}/ with a Tailscale certificate. Each device still needs a pairing token.</p><div class="toolbar">${button('Share with my tailnet','share-on','','class="primary"')}</div>`}`;
}
// QR pairing card: main holds the invite; this view shows one QR at a time and polls its requests every 2 s.
let pairView=null,pairTimer;
function pairCard(){
  const body=$('pair-body');if(!body)return;clearInterval(pairTimer);
  if(!state.pairAvailable){pairView=null;body.innerHTML='<p class="muted">Share with your tailnet first, then show a QR code for your phone.</p>';return;}
  if(!pairView){body.innerHTML=`<p class="muted">Your phone's camera opens NutType, which asks this computer to pair and shows a 6-digit code.</p><div class="toolbar">${button('Show QR code','pair-qr','','class="primary"')}</div>`;return;}
  body.innerHTML=`<img id="pair-qr" class="pair-qr" src="${pairView.image}" alt="QR code for pairing a phone"${pairView.link?` data-link="${html(pairView.link)}"`:''}><p class="muted">Scan it with your phone's camera. Valid until ${new Date(pairView.expiresAt).toLocaleTimeString()}.</p><div id="pair-requests"><p class="muted">Waiting for your phone…</p></div>${field('Code shown on your phone','pair-code','','text','Type the 6 digits from the phone to approve it.')}<div class="toolbar">${button('Approve','pair-approve','','class="primary"')}${button('Cancel','pair-cancel')}</div>`;
  const invite=pairView.invite;
  pairTimer=setInterval(async()=>{
    if(page!=='sharing'||!$('pair-requests')||pairView?.invite!==invite){clearInterval(pairTimer);return;}
    let pending;try{pending=await api.call('pair-pending');}catch{return;}
    if(pairView?.invite!==invite||!$('pair-requests'))return;
    if(!pending||pending.invite!==invite){pairView=null;notice('The pairing QR code expired. Show a new one.');pairCard();return;}
    $('pair-requests').innerHTML=pending.requests.length?pending.requests.map(x=>`<p>Pairing request from <b>${html(x.name)}</b></p>`).join(''):'<p class="muted">Waiting for your phone…</p>';
  },2000);
}
function environments(){
  $('page').classList.add('settings-like');
  const account=state.sconnect?.available?row('Account','<span id="account-text"></span>','<span id="account-actions" class="toolbar"></span>'):'';
  $('page').innerHTML=`${section('Environments',account+row('This computer',`<span id="relay-text"></span>`,`<span id="relay-badge" class="t3-badge"></span>`)+row('Transcribe with',`Change it in Settings${state.sconnect?.available?' (your computers or the speech server)':' with the speech server'} or with the cloud relay below.`,`<span id="route-text" class="t3-value"></span>`))}${cloudCard(state.cloud)}`;
  environmentView();speechView();
}
// Other ways to connect stays open across redraws (the relay checkbox redraws the page).
let otherWaysOpen=false;
function sharing(){
  $('page').classList.add('settings-like');
  $('page').innerHTML=`<div class="card"><h2>Add a phone</h2><div id="pair-body"></div></div><div class="card"><h2>Share with my devices</h2><div id="share-body"><p class="muted">Checking Tailscale…</p></div></div><details class="card" id="other-ways" ${otherWaysOpen?'open':''}><summary>Other ways to connect</summary><p class="muted">Android and iPhone send microphone audio to your NutType relay on your own machine. Phone and relay must reach each other.</p><label class="row-label"><input id="relay-enabled" type="checkbox" ${state.settings.relayEnabled?'checked':''}>Enable relay on loopback port ${state.settings.relayPort}</label><p class="muted">For your own proxy setup. Share with my devices above does not need it.</p><p>Relay: <b>${state.relayRunning?'Running':'Off'}</b></p><h3>Pair a device with a token</h3>${field('Device name','device-name','','text','Create a separate token for each device. Revoking one does not affect others.')}${button('Create pairing token','pair')}<div id="pairing-result" class="preview" hidden></div></details><div class="card"><h2>Paired devices</h2>${state.devices.length?state.devices.map(x=>`<div class="row"><div class="row-text"><h3>${html(x.name)}</h3><p>${date(x.createdAt)}</p></div>${button('Revoke','delete-devices',x.id,'class="danger"')}</div>`).join(''):empty('Your devices belong here.','Add a phone with the QR code above.')}</div>`;
  // A refused save (for example a sharing stop that could not be saved) redraws the checkbox from saved state.
  $('other-ways').ontoggle=()=>{otherWaysOpen=$('other-ways').open;};
  $('relay-enabled').onchange=async()=>{try{await call('settings',{settings:{relayEnabled:$('relay-enabled').checked}});}catch{}finally{await refresh();}};
  shareCard();pairCard();
}
function meetings(){
  const item=state.meetings.find(x=>x.id===selectedMeeting);
  $('page').innerHTML=`<div class="toolbar">${button('+ New meeting','new-meeting','','class="primary"')}${meeting.phase!=='idle'?button(['pausing','paused','resuming'].includes(meeting.phase)?'Resume':'Pause','pause-meeting','',meeting.can('pause')||meeting.can('resume')?'':'disabled')+button('Stop meeting','stop-meeting','',`class="danger" ${meeting.can('stop')?'':'disabled'}`):''}<span id="meeting-clock" class="muted">${meeting.phase!=='idle'?`${Math.floor(meetingSeconds/60)}:${String(meetingSeconds%60).padStart(2,'0')}`:''}</span></div><div class="note-layout"><div class="note-list">${state.meetings.map(x=>button(html(x.title),'open-meeting',x.id)).join('')||'<p class="muted">No meetings yet.</p>'}</div><div>${item?`<div class="card">${field('Meeting title','meeting-title',item.title)}<p class="muted">${date(item.createdAt)} · ${html(item.status)}. Speaker labels are editable. ${item.diarization?'Local acoustic speaker detection applied.':'Detect speakers after recording with a local speaker model.'}</p><div class="toolbar">${button('Summary / actions','summarize-meeting',item.id)}${button('Export transcript','export-meeting',item.id)}${button('Rename speaker','rename-speaker',item.id)}${button('Detect speakers','diarize-meeting',item.id)}${item.originalSegments?button('Restore original transcript','restore-meeting-transcript',item.id):''}${button('Delete','delete-meetings',item.id,'class="danger"')}</div><div class="preview">${html(item.summary||'Summary appears after local model processing.')}</div></div><div class="card"><h2>Transcript</h2><input type="search" id="meeting-search" placeholder="Search transcript…" aria-label="Search meeting transcript"><div id="meeting-transcript"></div></div><div class="card"><h2>My notes</h2><textarea id="meeting-notes" aria-label="Meeting notes">${html(item.notes)}</textarea><div class="actions">${button('Save notes','save-meeting',item.id)}</div></div><div class="card"><h2>Ask this meeting</h2>${field('Question','meeting-question','','text','Answers must cite transcript timestamps. Verify answers before relying on them.')}${button('Ask local model','chat-meeting',item.id)}<div id="meeting-answer" class="preview" aria-live="polite"></div></div>`:`<div class="card">${empty('Stay with the conversation.','Record a meeting, keep timestamped transcripts, and turn details into useful notes.')}<p class="muted">Recording requires participant consent. Microphone recording works locally; optional system audio depends on desktop support.</p></div>`}</div></div>`;
  if(item){const rows=()=>{const q=$('meeting-search').value.toLowerCase();$('meeting-transcript').innerHTML=item.segments.filter(x=>x.text.toLowerCase().includes(q)).map(x=>`<div class="meeting-segment"><time>${Math.floor(x.start/60)}:${String(Math.floor(x.start%60)).padStart(2,'0')}</time><strong>${html(item.speakers[x.speaker]??x.speaker)}</strong><span>${html(x.text)}</span></div>`).join('')||'<p class="muted">Transcript segments arrive while recording.</p>';};$('meeting-search').oninput=rows;rows();}
}
function meetingTools(){
  const toolbar=$('page').querySelector('.toolbar');toolbar.insertAdjacentHTML('beforeend',button('Import transcript','import-meeting')+button('Import calendar .ics','import-calendar'));
  const item=state.meetings.find(x=>x.id===selectedMeeting),panel=document.createElement('div');panel.className='card';
  panel.innerHTML=`<h2>Across your meetings</h2>${field('Ask about saved meetings','all-meetings-question')}${button('Ask local model','ask-meetings')}<div id="all-meetings-answer" class="preview" aria-live="polite"></div>`;
  $('page').append(panel);
  const upcoming=state.calendar.filter(x=>Date.parse(x.end??x.start)>Date.now()).sort((a,b)=>Date.parse(a.start)-Date.parse(b.start)).slice(0,8);
  if(upcoming.length){const calendar=document.createElement('div');calendar.className='card';calendar.innerHTML=`<h2>Upcoming calendar meetings</h2>${upcoming.map(x=>`<div class="row"><div class="row-text"><h3>${html(x.title)}</h3><p>${date(x.start)} ${html(x.location??'')}</p></div>${x.url?button('Open meeting link','meeting-link',x.id):''}</div>`).join('')}`;$('page').append(calendar);}
  if(item){const tools=document.createElement('div');tools.className='card';tools.innerHTML=`<h2>Meeting tools</h2><div class="toolbar">${button('Edit transcript','edit-transcript',item.id)}${button('Save transcript edits','save-transcript',item.id)}<select id="meeting-skill" aria-label="Reusable meeting skill">${state.transforms.map(x=>`<option value="${x.id}">${html(x.name)}</option>`).join('')}</select>${button('Apply skill','meeting-skill',item.id)}</div><p class="muted">Audio chunks stay on this device until meeting is deleted.</p><div class="toolbar">${(item.audioFiles??[]).map((file,index)=>button(`Play part ${index+1}`,'meeting-audio',String(index))).join('')}</div>${(item.documents??[]).map(doc=>`<h3>${html(doc.title)}</h3><div class="preview">${html(doc.text)}</div>`).join('')}`;$('page').append(tools);}
}
async function recoveryTools(){
  const items=await call('recoveries');if(page!=='history'||!items.length)return;
  const panel=document.createElement('div');panel.className='card';panel.innerHTML=`<h2>Recover unfinished recordings</h2><p class="muted">Audio is kept after failed transcription so your words can be recovered.</p>${items.map(item=>`<div class="row"><span>${date(item.at)}</span><div class="row-actions">${button('Retry','retry-recovery',item.name)}${button('Delete audio','delete-recovery',item.name,'class="danger"')}</div></div>`).join('')}`;$('history-list').prepend(panel);
}
async function newMeeting(){
  const title=await ask('Meeting title','Untitled meeting');if(title===null)return;
  const systemAudio=state.platform==='win32'&&confirm('Include system audio? Your microphone also records. Only record with participant consent.');
  const item=await call('meeting-create',{title});selectedMeeting=item.id;meetingSeconds=0;meetingSource=item.id;
  clearInterval(meetingTimer);meetingTimer=setInterval(()=>{if(meeting.phase==='recording')meetingSeconds++;if($('meeting-clock'))$('meeting-clock').textContent=`${Math.floor(meetingSeconds/60)}:${String(meetingSeconds%60).padStart(2,'0')}`;},1000);
  try{const route=await meeting.start({id:item.id,meeting:true,systemAudio,microphones:state.microphones,onChunk:(audio,start)=>call('meeting-chunk',{id:item.id,audio:audio.buffer,start})});if(route!==null)showRoute(route);}
  catch(error){notice(error.message,true);}
  if(meeting.phase==='idle')clearInterval(meetingTimer);
  await refresh();
}
async function navigate(next){let discarded=false;if(page==='scratchpad')try{await saveNote();}catch(error){if(!confirm(`${error.message}\nLeave and discard unsaved note changes?`))return;discarded=true;}page=next;notice('');await refresh();if(discarded)notice('Unsaved note changes discarded. Last saved version remains.',true);}
document.addEventListener('click',async event=>{
  const pageButton=event.target.closest('[data-page]');if(pageButton){await navigate(pageButton.dataset.page);return;}
  const control=event.target.closest('[data-action]');if(!control)return;
  const action=control.dataset.action,id=control.dataset.id;
  try{
    if(action.startsWith('add-')){openEntry(action.slice(4));return;}
    if(action.startsWith('edit-')){openEntry(action.slice(5),id);return;}
    if(action==='delete-recovery'){if(confirm('Delete this saved recording?')){await call('recovery-delete',{name:id});await refresh();}return;}
    if(action.startsWith('delete-')){const collection=action.slice(7);if(!id)return;if(confirm(`Delete this ${collection==='history'?'dictation':collection==='devices'?'device pairing':'entry'}?`)){await call('entry-delete',{collection,id});if(collection==='notes'&&selectedNote===id)selectedNote='';if(collection==='meetings'&&selectedMeeting===id)selectedMeeting='';await refresh();}return;}
    switch(action){
      // The warning shows before the refresh: the main process worded it for this moment, and a refresh takes time.
      case 'retry-recovery':{const result=await call('recovery-retry',{name:id});if(result?.warning)notice(result.warning,true);await refresh();break;}
      case 'import-meeting':await call('meeting-import');await refresh();break;
      case 'import-calendar':await call('calendar-import');await refresh();break;
      case 'ask-meetings':{const result=await call('meetings-chat',{question:$('all-meetings-question').value});$('all-meetings-answer').textContent=result.text;break;}
      case 'meeting-link':await call('open-link',{url:state.calendar.find(x=>x.id===id).url});break;
      case 'meeting-skill':await call('meeting-skill',{id,skill:$('meeting-skill').value});await refresh();break;
      case 'meeting-audio':{const bytes=await call('meeting-audio',{id:selectedMeeting,index:Number(id)});await new Audio(`data:audio/wav;base64,${bytes}`).play();break;}
      case 'edit-transcript':{const item=state.meetings.find(x=>x.id===id);$('meeting-transcript').innerHTML=item.segments.map((segment,index)=>`<label for="segment-${index}">${Math.floor(segment.start)}s</label><input data-speaker="${index}" aria-label="Speaker for segment ${index+1}" value="${html(segment.speaker)}"><textarea id="segment-${index}" data-segment="${index}">${html(segment.text)}</textarea>`).join('');break;}
      case 'save-transcript':{const item=state.meetings.find(x=>x.id===id),segments=structuredClone(item.segments);document.querySelectorAll('[data-segment]').forEach(el=>segments[Number(el.dataset.segment)].text=el.value);document.querySelectorAll('[data-speaker]').forEach(el=>segments[Number(el.dataset.speaker)].speaker=el.value);await call('meeting-save',{id,segments});await refresh();break;}
      case 'record-draft':await call('record',{destination:'draft'});break;
      case 'record-note':await call('record',{destination:'note'});break;
      case 'copy-practice':await call('copy',{text:$('practice').value});notice('Copied.');break;
      case 'go-dictionary':await navigate('dictionary');break;
      case 'copy-history':await call('copy',{text:state.history.find(x=>x.id===id).text});notice('Copied.');break;
      case 'raw-history':{const item=state.history.find(x=>x.id===id);await call('history-raw',{id,raw:item.text!==item.raw});await refresh();break;}
      case 'play-audio':{const bytes=await call('audio',{id});const audio=new Audio(`data:audio/wav;base64,${bytes}`);await audio.play();break;}
      case 'learn':{const alias=await ask('Which recognized phrase needs correction?');if(!alias)break;const word=await ask('What is correct spelling?');if(word){await call('learn-correction',{alias,word});await refresh();notice('Correction added to dictionary.');}break;}
      case 'clear-history':if(confirm('Delete all dictation history and saved dictation audio?')){await call('clear-history');await refresh();}break;
      case 'choose-style':{const styles={...state.settings.styles,[control.dataset.category]:id};await call('settings',{settings:{styles}});await refresh();break;}
      case 'test-transform':{const result=await call('transform',{id:$('test-transform').value,text:$('transform-source').value});$('transform-result').textContent=result.text;break;}
      case 'new-note':if(noteTabs.length>=5){notice('Five tabs are open. Close a tab before opening another.');break;}await saveNote();selectedNote='';if(!noteTabs.includes('draft'))noteTabs.push('draft');scratchpad();break;
      case 'open-note':await saveNote();selectedNote=id==='draft'?'':id;if(!noteTabs.includes(id)){if(noteTabs.length>=5){notice('Close a tab before opening another note.');break;}noteTabs.push(id);}scratchpad();break;
      case 'close-tab':event.stopPropagation();await saveNote();noteTabs=noteTabs.filter(x=>x!==id);selectedNote=noteTabs.find(x=>x!=='draft')??'';scratchpad();break;
      case 'format':$('note-editor').focus();document.execCommand(id);$('note-editor').dispatchEvent(new Event('input'));break;
      case 'note-image':{const input=document.createElement('input');input.type='file';input.accept='image/png,image/jpeg,image/webp,image/gif';input.onchange=()=>{const file=input.files[0];if(!file)return;if(file.size>700000){notice('Use an image smaller than 700 KB.',true);return;}const reader=new FileReader();reader.onload=()=>{$('note-editor').focus();document.execCommand('insertImage',false,reader.result);$('note-editor').dispatchEvent(new Event('input'));};reader.readAsDataURL(file);};input.click();break;}
      case 'copy-note':await call('copy',{text:$('note-editor').innerText});notice('Copied.');break;
      case 'export-note':download(($('note-title').value||'nuttype-note')+'.txt',$('note-editor').innerText);break;
      case 'note-versions':{const item=state.notes.find(x=>x.id===selectedNote);$('note-versions').innerHTML=(item?.versions??[]).map((v,index)=>`<div class="version">${date(v.at)} · ${html(v.source)} ${button('Restore','restore-note',String(index),'class="small"')}</div>`).join('')||'<p class="muted">Earlier saved versions appear here.</p>';break;}
      case 'restore-note':await call('note-restore',{id:selectedNote,index:Number(id)});await refresh();break;
      case 'model-download':try{await call('model-download',{id,use:!modelCatalog.current});notice('Model downloaded and checked.');}finally{await afterModelChange().catch(()=>{});}break;
      case 'models-refresh':{const again=document.querySelector('[data-action=models-refresh]');again.disabled=true;notice('Refreshing model list…');
        try{const {added,waiting}=await call('models-refresh');await loadModels();notice(`Model list refreshed. ${added.length?`New: ${added.join(', ')}.`:'No new models.'}${waiting?` ${waiting} more need${waiting===1?'s':''} a newer NutType.`:''}`);}finally{again.disabled=false;if(document.activeElement===document.body)again.focus();}break;}
      case 'model-cancel':await call('model-cancel',{id});break;
      case 'model-use':{notice('Loading model…');await call('model-use',{id});await afterModelChange();notice('Model selected.');break;}
      case 'model-use-t3':notice('Copying and checking…');await call('model-use-existing',{id,path:'t3'});await afterModelChange();notice("Copied from T3 Code and checked.");break;
      case 'model-use-existing':{const path=$('existing-model').value.trim();if(!path){$('existing-model').focus();break;}notice('Copying and checking…');const {copied}=await call('model-use-existing',{path});if($('existing-model'))$('existing-model').value='';await afterModelChange();notice(`${copied} copied and checked. Press Use model to dictate with it.`);break;}
      case 'model-remove':if(confirm('Delete this model file from this computer?')){await call('model-remove',{id});await afterModelChange();notice('Model deleted.');}break;
      case 'model-stop-using':{await call('model-stop-using',{});await afterModelChange();notice('No speech model selected.');break;}
      case 'open-license':event.preventDefault();await call('open-link',{url:control.getAttribute('href')});break;
      case 'browse-model':{const filename=await call('choose-model');if(filename){notice('Loading model…');await call('model-use-file',{path:filename});await afterModelChange();notice('Model selected.');}break;}
      case 'use-other-model':{const file=$('other-model').value;if(file){notice('Loading model…');await call('model-use-file',{path:file});await afterModelChange();notice('Model selected.');}break;}
      case 'browse-speaker-model':{const filename=await call('choose-model');if(filename){$('diarizationModelPath').value=filename;await saveField($('diarizationModelPath'));}break;}
      case 'load-model':await saving;$('model-info').textContent='Loading local model…';{const info=await call('model-load');$('model-info').textContent=`${info.variant} · ${info.backend} · ${info.device}. Languages: ${info.capabilities.languages.join(', ')||'Model default'}`;}break;
      case 'unload-model':await call('model-unload');$('model-info').textContent='Model unloaded from memory.';break;
      case 'mic-up':case 'mic-down':await moveMicrophone(action,Number(id));break;
      case 'mic-remove':await saveMicrophones(state.microphones.filter((_,index)=>index!==Number(id)));break;
      case 'mic-add':await addMicrophone();break;
      case 'mic-test':await micTest();break;
      case 'mic-test-stop':finishMicTest();break;
      case 'mic-test-play':await micPlay();break;
      case 'mic-test-cancel':{cancelMicTest();micRun++;micTestView(micSample?'done':'idle',micSample?'Stopped.':'Test cancelled.');break;}
      case 'find-models':{const url=$('llmUrl'),field=$('llmModel'),asked=url.value,models=await call('llm-models',{url:asked});if(!field.isConnected||url.value!==asked)break;
        $('llm-models').textContent=models.length?`Loaded: ${models.join(', ')}`:'No models loaded.';if(models[0]&&!field.value.trim()){field.value=models[0];await saveField(field);}break;} // a chosen model ID is never replaced
      case 'sconnect-sign-in':case 'sconnect-cancel':case 'sconnect-sign-out':case 'sconnect-retry':case 'sconnect-open':await call(action);break;
      case 'transcribe-with-refresh':await loadComputers();break;
      case 'cleanup-with-refresh':await loadCleaners();break;
      case 'forget-speech-token':await queueSave(async()=>{await call('speech-token',{token:''});await refresh(false);speechView();notice('Speech server token removed.');});break; // queued: a token save still running must not land after it
      case 'cloud-pair':notice('Finish sign-in in your browser if it opens…');await call('cloud-pair',{code:$('cloud-code').value});await refresh();notice('Cloud relay paired.');break;
      case 'cloud-sign-in':notice('Finish sign-in in your browser…');await call('cloud-sign-in');await refresh();notice('Signed in to cloud relay.');break;
      case 'cloud-select':await call('cloud-select',{selected:!state.cloud.selected});await refresh();break;
      case 'cli-cleanup-on':{const body=$('cloud-cleanup-body');if(body)body.innerHTML=`<p class="muted">Checking ${id==='claude'?'Claude Code':'Codex'} sign-in…</p>`;try{await call('cli-cleanup-on',{provider:id});}finally{await refresh();}break;}
      case 'cli-cleanup-off':await call('cli-cleanup-off');await refresh();break;
      case 'share-on':{const body=$('share-body');if(body)body.innerHTML='<p class="muted">Checking Tailscale…</p>';try{await call('share-on');}finally{await refresh();}break;}
      case 'share-off':{try{const result=await call('share-off');notice(result.message);}finally{await refresh();}break;}
      case 'pair-qr':pairView=await call('pair-qr');pairCard();break;
      case 'pair-approve':{if(!pairView)break;const result=await call('pair-approve',{invite:pairView.invite,code:$('pair-code').value});pairView=null;await refresh();notice(`Paired ${result.name}.`);break;}
      case 'pair-cancel':{if(pairView)await call('pair-cancel',{invite:pairView.invite});pairView=null;pairCard();break;}
      case 'copy-share-url':await call('copy',{text:state.share.url});notice('Address copied.');break;
      case 'cloud-forget':if(confirm('Forget the cloud relay pairing on this computer? Also revoke this device on the relay host.')){await call('cloud-forget');await refresh();}break;
      case 'linux-input':await call('enable-linux-input');notice('Desktop input permission granted.');break;
      case 'update-check':try{await call('update-check');}finally{loadFleet(true);}break;
      case 'update-all':{fleetBusy=true;updateView();let done;try{done=await call('update-all');}finally{fleetBusy=false;updateView();}fleetAnswers(done.asked);if(done.note)notice(done.note,true);await loadFleet();break;}
      case 'update-cancel':await call('update-cancel');break;
      case 'update-download':await call('update-download');break;
      case 'update-restart':await call('update-restart');break;
      case 'export':await call('export');notice('Preferences exported.');break;
      case 'export-content':await call('export',{includeContent:true});notice('Backup exported.');break;
      case 'import':await call('import');await refresh();break;
      case 'pair':{const result=await call('pair',{name:$('device-name').value});$('pairing-result').hidden=false;$('pairing-result').classList.add('token');$('pairing-result').textContent=`Token shown once. Keep it private.\n${result.token}\nRelay port: ${result.port}`;await refresh(false);break;}
      case 'new-meeting':await newMeeting();break;
      case 'open-meeting':selectedMeeting=id;render();break;
      case 'pause-meeting':{
        if(meeting.can('pause')){await meeting.pause();break;}
        const offset=meetingSeconds,source=meetingSource;
        const route=await meeting.resume({id:source,meeting:true,microphones:state.microphones,onChunk:(audio,start)=>call('meeting-chunk',{id:source,audio:audio.buffer,start:start+offset})});
        if(route!==null)showRoute(route);break;
      }
      case 'stop-meeting':if(!meeting.can('stop'))break;clearInterval(meetingTimer);await meeting.finish();await refresh();if(state.settings.diarizationModelPath){notice('Detecting speakers with local model…');await call('meeting-diarize',{id:meetingSource});await refresh();notice('Speaker detection ready. Verify labels against audio.');}break;
      case 'save-meeting':await call('meeting-save',{id,title:$('meeting-title').value,notes:$('meeting-notes').value});await refresh(false);notice('Meeting notes saved.');break;
      case 'summarize-meeting':notice('Summarizing with local model…');await call('meeting-summary',{id});await refresh();notice('Summary ready. Verify action items against transcript.');break;
      case 'chat-meeting':{const result=await call('meeting-chat',{id,question:$('meeting-question').value});$('meeting-answer').textContent=result.text;break;}
      case 'restore-meeting-transcript':await call('meeting-restore-transcript',{id});await refresh();notice('Original transcript restored.');break;
      case 'diarize-meeting':notice('Detecting speakers with local model…');await call('meeting-diarize',{id});await refresh();notice('Speaker detection ready. Verify labels against audio.');break;
      case 'rename-speaker':{const item=state.meetings.find(x=>x.id===id),speakers=[...new Set(item.segments.map(x=>x.speaker))];const speaker=speakers.length===1?speakers[0]:await ask('Speaker label ('+speakers.join(', ')+')',speakers[0]??'Speaker 1');if(!speaker)break;if(!speakers.includes(speaker))throw new Error('Choose a speaker label from transcript.');const name=await ask('Name for '+speaker,item.speakers[speaker]??speaker);if(name){await call('meeting-save',{id,speakers:{...item.speakers,[speaker]:name}});await refresh();}break;}
      case 'export-meeting':{const item=state.meetings.find(x=>x.id===id);download(item.title+'.txt',`${item.title}\n\n${item.summary}\n\n${item.segments.map(x=>`[${Math.floor(x.start)}s] ${item.speakers[x.speaker]??x.speaker}: ${x.text}`).join('\n')}\n\nNotes:\n${item.notes}`);break;}
    }
  }catch(error){notice(error.message,true);}
});
function download(name,text){const url=URL.createObjectURL(new Blob([text],{type:'text/plain;charset=utf-8'})),a=document.createElement('a');a.href=url;a.download=name.replace(/[<>:"/\\|?*]/g,'-');a.click();setTimeout(()=>URL.revokeObjectURL(url),5000);}
$('entry-form').onsubmit=async event=>{event.preventDefault();try{const data=Object.fromEntries(new FormData(event.currentTarget));await call('entry-save',{collection:entryEdit.collection,entry:{...data,...(entryEdit.id?{id:entryEdit.id}:{})}});$('editor-dialog').close();await refresh();}catch(error){$('entry-error').textContent=error.message;}};
$('close-dialog').onclick=$('dialog-cancel').onclick=()=>$('editor-dialog').close();
$('record-top').onclick=()=>call('record',{destination:page==='scratchpad'?'note':'draft'}).catch(()=>{});
$('stop').onclick=()=>call('stop');$('cancel').onclick=()=>call('cancel');$('theme-toggle').onclick=async()=>{await call('settings',{settings:{theme:document.body.classList.contains('dark')?'light':'dark'}});await refresh(false);};
$('paste-latest').onclick=()=>call('native-controls').catch(()=>{});
$('undo-rewrite').onclick=async()=>{try{
  if(state.undoDestination==='external'){await call('native-controls',{undo:true});return;}
  const target=state.undoDestination==='transform'?'transforms':'home';if(page!==target)await navigate(target);if(page!==target)return;
  const result=await call('undo-transform',{text:practiceDraft});
  if(result.destination==='draft'){practiceDraft=result.text;$('practice').value=practiceDraft;}else $('transform-result').textContent=result.text;
  notice('Original words restored.');
}catch{}};
api.on('navigate',next=>navigate(next));api.on('error',message=>notice(message,true));
api.on('changed',()=>refresh(!['scratchpad','settings','meetings','sharing','environments','transforms'].includes(page)).then(()=>{speechView();environmentView();if(!!state.sconnect?.signedIn!==computersSignedIn){loadComputers();loadCleaners();loadFleet();}else{chooserView();cleanerView();}if(page==='sharing'){shareCard();if(!state.pairAvailable&&pairView){pairView=null;pairCard();}else if(!pairView)pairCard();}updateView();if($('models-body'))return loadModels();}).catch(()=>{}));
api.on('update-progress',({bytes})=>$('update-progress')?.setAttribute('value',bytes));
// Every download end (success, failure or cancel, also one started before a reload) refreshes the Models card.
api.on('models-changed',()=>{if($('models-body'))loadModels().catch(()=>{});});
api.on('model-progress',({id,bytes})=>{modelProgress[id]=bytes;const row=[...document.querySelectorAll('[data-model]')].find(node=>node.dataset.model===id);row?.querySelector('progress')?.setAttribute('value',bytes);});
document.addEventListener('input',event=>{if(event.target.id==='model-search'){modelQuery=event.target.value;drawModelList();}});
document.addEventListener('change',event=>{if(event.target.dataset.setting)saveField(event.target);if(event.target.id==='transcribe-with')chooseComputer(event.target.value);if(event.target.id==='cleanup-with')chooseCleaner(event.target.value);if(event.target.id==='floatingButton')call('floating-button',{on:event.target.checked}).catch(()=>{});if(event.target.id==='model-language'){modelLanguage=event.target.value;drawModelList();}if(event.target.id==='model-sort'){modelSort=event.target.value;drawModelList();}});
api.on('level',level=>{$('level').value=level;document.body.style.setProperty('--level',level);});
const applyStatus=value=>{document.body.dataset.phase=value.phase;document.querySelectorAll('[data-action="record-draft"]').forEach(control=>control.disabled=value.phase!=='idle');$('status').textContent=value.message;$('stop').hidden=!['recording','starting'].includes(value.phase);$('cancel').hidden=value.phase==='idle';$('record-top').disabled=value.phase!=='idle';$('paste-latest').disabled=value.phase!=='idle'||!state?.canPaste;$('undo-rewrite').disabled=value.phase!=='idle'||!state?.canUndo;};
api.on('status',applyStatus);
api.on('transcript',async result=>{if(result.destination==='note'&&$('note-editor')){$('note-editor').focus();document.execCommand('insertText',false,result.text);await saveNote('dictated');}else{if(page!=='home')await navigate('home');practiceDraft+=(practiceDraft?' ':'')+result.text;$('practice').value=practiceDraft;}});
document.addEventListener('capture-error',event=>notice(event.detail,true));
navigator.mediaDevices.addEventListener('devicechange',()=>{if($('mic-list'))drawMicrophones().catch(()=>{});});
document.addEventListener('keydown',async event=>{if(event.key==='Escape'){await call('cancel');return;}if(page==='scratchpad'&&event.ctrlKey){if(event.key==='s'){event.preventDefault();await saveNote();}if(event.key==='t'){event.preventDefault();document.querySelector('[data-action="new-note"]')?.click();}if(event.key==='w'){event.preventDefault();await saveNote();noteTabs=noteTabs.filter(x=>x!==selectedNote);selectedNote=noteTabs[0]??'';scratchpad();}}});
window.addEventListener('beforeunload',()=>{if(saveTimer)saveNote();});
await refresh();if(!document.body.dataset.phase)applyStatus(state.status);if(state.recovery)notice(state.recovery,true);
