let text='';
const $=id=>document.getElementById(id);
async function refresh(){const state=await window.nuttype.call('state'),busy=state.status.phase!=='idle';$('paste').disabled=busy||!state.canPaste;$('undo').disabled=busy||!state.canUndo||state.undoDestination!=='external';}
// New words on the way: the cached text is stale, so Copy hides until a result brings words again.
window.nuttype.on('status',status=>{if(['starting','recording','processing','rewriting'].includes(status.phase)){text='';$('copy').hidden=true;}document.body.dataset.phase=status.phase;const title={recording:'Listening…',processing:'Transcribing…',rewriting:'Rewriting…'}[status.phase]??'NutType';$('state').textContent=title;$('message').textContent=status.message===title?'':status.message;if(status.phase!=='recording')$('level').value=0;$('stop').hidden=!['recording','starting'].includes(status.phase);refresh().catch(()=>{});});
window.nuttype.on('level',level=>$('level').value=level);
window.nuttype.on('result',result=>{text=result.text??'';$('message').textContent=result.warning??'Words ready.';$('copy').hidden=!text;});
$('stop').onclick=()=>window.nuttype.call('stop');$('cancel').onclick=()=>window.nuttype.call('cancel');$('open').onclick=()=>window.nuttype.call('navigate',{page:'home'});$('copy').onclick=()=>window.nuttype.call('copy',{text}).catch(error=>{$('message').textContent=error.message;});
// Paste and Undo report through main's status (a late reply never covers newer words); only a refusal that started nothing shows here.
const run=async action=>{const before=$('message').textContent;try{await window.nuttype.call(action);}catch(error){if($('message').textContent===before)$('message').textContent=error.message;}await refresh();};
$('paste').onclick=()=>run('paste-last');$('undo').onclick=()=>run('undo-transform');
window.nuttype.on('changed',()=>refresh().catch(()=>{}));
refresh().catch(()=>{});
