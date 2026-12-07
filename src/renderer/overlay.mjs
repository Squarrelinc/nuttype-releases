let text='';
const $=id=>document.getElementById(id);
async function refresh(){const state=await window.nuttype.call('state'),busy=state.status.phase!=='idle';$('paste').disabled=busy||!state.canPaste;$('undo').disabled=busy||!state.canUndo||state.undoDestination!=='external';}
window.nuttype.on('status',status=>{document.body.dataset.phase=status.phase;const title={recording:'Listening…',processing:'Transcribing…',rewriting:'Rewriting…'}[status.phase]??'NutType';$('state').textContent=title;$('message').textContent=status.message===title?'':status.message;if(status.phase!=='recording')$('level').value=0;$('stop').hidden=!['recording','starting'].includes(status.phase);refresh().catch(()=>{});});
window.nuttype.on('level',level=>$('level').value=level);
window.nuttype.on('result',result=>{text=result.text??'';$('message').textContent=result.warning??'Words ready.';$('copy').hidden=!text;});
$('stop').onclick=()=>window.nuttype.call('stop');$('cancel').onclick=()=>window.nuttype.call('cancel');$('open').onclick=()=>window.nuttype.call('navigate',{page:'home'});$('copy').onclick=()=>window.nuttype.call('copy',{text});
$('paste').onclick=async()=>{try{await window.nuttype.call('paste-last');$('message').textContent='Pasted.';}catch(error){$('message').textContent=error.message;}};
$('undo').onclick=async()=>{try{await window.nuttype.call('undo-transform');$('message').textContent='Original words restored.';await refresh();}catch(error){$('message').textContent=error.message;}};
window.nuttype.on('changed',()=>refresh().catch(()=>{}));
refresh().catch(()=>{});
