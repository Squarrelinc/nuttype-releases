// Edge dock. Main sizes the window: a thin pill, or the open stack while hovered. The window never takes focus,
// so dictation pastes into the app the user was typing in.
const $=id=>document.getElementById(id),api=window.nuttype,body=document.body;
let want=false,timer,held=false,skip=false,pointer;
const readable=value=>value.split('+').map(part=>part.replace('Control','Ctrl').replace('Super','Win')).join(' + ');
async function refresh(){const state=await api.call('state');body.dataset.phase=state.status.phase;$('tip').textContent=`Dictate ${readable(state.settings.dictationShortcut)}`;}
// Later calls win: a leave during a pending expand collapses again, in order.
const open=async()=>{want=true;await api.call('floating',{act:'expand'});if(want)body.dataset.open='';};
const close=()=>{want=false;delete body.dataset.open;$('tip').hidden=true;return api.call('floating',{act:'collapse'});};
$('dock').onmouseenter=()=>open().catch(()=>{});
$('dock').onmouseleave=()=>{if(!timer&&!held)close().catch(()=>{});};
const dictate=$('dictate');
dictate.onmouseenter=()=>{const tip=$('tip'),box=dictate.getBoundingClientRect();tip.hidden=false;tip.style.top=`${box.top+(box.height-tip.offsetHeight)/2}px`;};
dictate.onmouseleave=()=>$('tip').hidden=true;
// Tap: hands-free toggle (click, so assistive tech can invoke it). Hold past 300 ms: push to talk until release (main starts
// it only from idle). A hold never toggles afterwards, even one that began while busy.
// One pointer owns a hold: a second finger neither presses nor releases.
dictate.onpointerdown=event=>{if(pointer!==undefined)return;skip=false;if(event.button!==0)return;pointer=event.pointerId;dictate.setPointerCapture(event.pointerId);timer=setTimeout(()=>{timer=undefined;held=true;api.call('floating',{act:'press'}).catch(()=>{});},300);};
const release=event=>{if(event?.pointerId!==undefined&&event.pointerId!==pointer)return;pointer=undefined;clearTimeout(timer);timer=undefined;if(!held)return;held=false;skip=true;api.call('floating',{act:'release'}).catch(()=>{});if(!$('dock').matches(':hover'))close().catch(()=>{});};
// Lost capture or a hidden dock never sees pointerup: end the hold (or its pending press) there too.
dictate.onpointerup=release;dictate.onpointercancel=release;dictate.onlostpointercapture=release;
document.addEventListener('visibilitychange',()=>{if(document.hidden){release(null);close().catch(()=>{});}});
dictate.onclick=()=>{if(skip){skip=false;return;}if(pointer!==undefined)return; // a hold in progress owns Dictate: another pointer's tap does nothing
api.call('floating',{act:'toggle'}).catch(()=>{});};
$('meeting').onclick=()=>api.call('navigate',{page:'meetings'}).catch(()=>{});
$('scratchpad').onclick=()=>api.call('navigate',{page:'scratchpad'}).catch(()=>{});
api.on('status',status=>{body.dataset.phase=status.phase;});
api.on('changed',()=>refresh().catch(()=>{}));
refresh().catch(()=>{});
