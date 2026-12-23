// The one dictation bar: a thin pill at rest, tools while hovered, a waveform while a dictation runs, a message card when
// something needs the user. Main sizes and places the window for the mode set here. The window never takes focus, so
// dictation lands in the app the user was typing in.
const $=id=>document.getElementById(id),api=window.nuttype,body=document.body;
let text='',phase='idle',raised=false,over=false,leaving,settling,back=false,want='rest',grab,moving=false,timer,held=false,skip=false,pointer;
const readable=value=>value.split('+').map(part=>part.replace('Control','Ctrl').replace('Super','Win')).join(' + ');
const tips={dictate:'Dictate',meeting:'Meeting record',scratchpad:'Scratchpad'};
async function refresh(){
  const state=await api.call('state'),busy=state.status.phase!=='idle';
  $('paste').disabled=busy||!state.canPaste;$('undo').disabled=busy||!state.canUndo||state.undoDestination!=='external';
  body.dataset.edge=state.bar.edge;tips.dictate=`Dictate ${readable(state.settings.dictationShortcut)}`;
}
// A mouse push to talk keeps the tools (its button must stay to see the release); a drag keeps whatever shows.
function mode(){if(moving)return want;if(raised&&!held)return phase==='idle'?'note':'live';return over||held?'open':'rest';}
// Shrinking moves the window's corner, so for a moment pointer positions can mean the old place or the new one and could
// open the bar again, in a loop. Hover waits until the resting window has settled, then
// opens it if the pointer moved onto the pill meanwhile and stayed.
const settle=()=>{clearTimeout(settling);settling=setTimeout(()=>{settling=undefined;if(want==='rest'&&back)enter();},150);};
window.addEventListener('resize',()=>{if(want==='rest')settle();});
// The window grows before its content and shrinks after it, so nothing is cut off. Later modes win.
async function sync(){
  const next=mode();if(next===want)return;want=next;
  if(next!=='open')$('tip').hidden=true;if(next==='rest'){body.dataset.mode=next;back=false;settle();}
  await api.call('bar',{act:'size',mode:next});if(want===next)body.dataset.mode=next;
}
const update=()=>{sync().catch(()=>{});};
const bar=$('bar');
// mousemove, not mouseenter: Chromium replays a resting pointer's old position as an enter after a resize.
const enter=()=>{if(want==='rest'&&settling){back=true;return;}clearTimeout(leaving);leaving=undefined;if(!over){over=true;update();}};
bar.onmousemove=enter;
bar.onmouseleave=()=>{back=false;clearTimeout(leaving);leaving=setTimeout(()=>{over=false;update();},200);};
for(const id of Object.keys(tips)){
  const button=$(id);
  button.onmouseenter=()=>{const tip=$('tip');tip.textContent=tips[id];tip.hidden=false;const box=button.getBoundingClientRect();tip.style.top=body.dataset.edge==='bottom'?'':`${box.top+box.height/2}px`;};
  button.onmouseleave=()=>{$('tip').hidden=true;};
}
// Drag from anywhere on the bar, past 4 px: main moves the window with the cursor and snaps it to an edge on release.
bar.onpointerdown=event=>{if(event.button===0&&!grab)grab={id:event.pointerId,x:event.screenX,y:event.screenY,at:{x:Math.round(event.clientX),y:Math.round(event.clientY)}};};
// On the page, not the bar: a fast first move is already off the bar.
document.onpointermove=event=>{
  if(!grab||event.pointerId!==grab.id||held)return;
  if(!moving){
    if(Math.hypot(event.screenX-grab.x,event.screenY-grab.y)<=4)return;
    clearTimeout(timer);timer=undefined; // a drag is no hold, even before the capture moves over
    moving=true;skip=true;body.dataset.moving='';$('tip').hidden=true;bar.setPointerCapture(event.pointerId);
  }
  api.call('bar',{act:'drag',...grab.at}).catch(()=>{});
};
const drop=event=>{
  if(!grab||event&&event.pointerId!==grab.id)return;grab=undefined;if(!moving)return;
  moving=false;over=false;delete body.dataset.moving;api.call('bar',{act:'drop'}).catch(()=>{});update();
};
document.onpointerup=drop;document.onpointercancel=drop;
bar.onlostpointercapture=event=>{if(event.target===bar)drop(event);};
const dictate=$('dictate');
// Tap: hands-free toggle (click, so assistive tech can invoke it). Hold past 300 ms: push to talk until release (main starts
// it only from idle). A hold never toggles afterwards, even one that began while busy.
// One pointer owns a hold: a second finger neither presses nor releases.
dictate.onpointerdown=event=>{if(pointer!==undefined)return;skip=false;if(event.button!==0)return;pointer=event.pointerId;dictate.setPointerCapture(event.pointerId);timer=setTimeout(()=>{timer=undefined;held=true;api.call('bar',{act:'press'}).catch(()=>{});},300);};
const release=event=>{if(event?.pointerId!==undefined&&event.pointerId!==pointer)return;pointer=undefined;clearTimeout(timer);timer=undefined;if(!held)return;held=false;skip=true;api.call('bar',{act:'release'}).catch(()=>{});update();};
// Lost capture (a drag takes it) or a hidden bar never sees pointerup: end the hold (or its pending press) there too.
dictate.onpointerup=release;dictate.onpointercancel=release;dictate.onlostpointercapture=release;
document.addEventListener('visibilitychange',()=>{if(document.hidden){release(null);drop();over=false;update();}});
dictate.onclick=()=>{if(skip){skip=false;return;}if(pointer!==undefined)return; // a hold in progress owns Dictate: another pointer's tap does nothing
api.call('bar',{act:'toggle'}).catch(()=>{});};
$('meeting').onclick=()=>api.call('navigate',{page:'meetings'}).catch(()=>{});
$('scratchpad').onclick=()=>api.call('navigate',{page:'scratchpad'}).catch(()=>{});
// The waveform: the latest microphone levels, newest last.
const waves=[...$('wave').children],levels=waves.map(()=>0);
const draw=()=>waves.forEach((wave,index)=>{const scale=Math.max(.14,Math.min(1,levels[index]));wave.style.transform=body.dataset.edge==='bottom'?`scaleY(${scale})`:`scaleX(${scale})`;});
api.on('level',level=>{levels.push(level);levels.shift();draw();});
api.on('status',status=>{
  phase=status.phase;raised=!!status.raised;body.dataset.phase=phase;
  // New words on the way: the cached text is stale, so Copy hides until a result brings words again.
  if(['starting','recording','processing','rewriting'].includes(phase)){text='';$('copy').hidden=true;}
  const title={recording:'Listening…',processing:'Transcribing…',rewriting:'Rewriting…'}[phase]??'NutType';
  $('state').textContent=title;$('message').textContent=status.message===title?'':status.message;
  if(phase!=='recording'){levels.fill(0);draw();}
  $('stop').hidden=!['recording','starting'].includes(phase);refresh().catch(()=>{});update();
});
api.on('result',result=>{text=result.text??'';$('message').textContent=result.warning??'Words ready.';$('copy').hidden=!text;});
$('stop').onclick=()=>api.call('stop');$('cancel').onclick=()=>api.call('cancel');$('dismiss').onclick=()=>api.call('bar',{act:'dismiss'});
$('open').onclick=()=>api.call('navigate',{page:'home'});$('copy').onclick=()=>api.call('copy',{text}).catch(error=>{$('message').textContent=error.message;});
// Paste and Undo report through main's status (a late reply never covers newer words); only a refusal that started nothing shows here.
const run=async action=>{const before=$('message').textContent;try{await api.call(action);}catch(error){if($('message').textContent===before)$('message').textContent=error.message;}await refresh();};
$('paste').onclick=()=>run('paste-last');$('undo').onclick=()=>run('undo-transform');
api.on('changed',()=>refresh().catch(()=>{}));
refresh().catch(()=>{});
