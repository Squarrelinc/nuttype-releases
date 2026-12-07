// Meeting capture transitions with one owner: idle, starting, recording, pausing, paused, resuming, stopping.
// Each action runs only from the phase that allows it and sets the next phase only after its capture work settles:
// Resume is never offered before Pause has flushed, and nothing reopens a stopped meeting. start and resume
// return the reported route ('' when unknown) or null when Stop overtook them.
export function meetingControl({begin,end,stop,onChange=()=>{}}){
  let phase='idle';
  // A later meeting can enter the same phase while an old microphone request settles.
  let transition=0;
  const set=next=>{
    const owner=++transition;
    phase=next;
    onChange(next);
    return owner;
  };
  const control={
    get phase(){return phase;},
    can:action=>({pause:phase==='recording',resume:phase==='paused',stop:phase!=='idle'&&phase!=='stopping'})[action],
    async start(options){
      if(phase!=='idle')return null;
      const owner=set('starting');
      let route;
      try{route=await begin(options);}
      catch(error){
        if(transition!==owner)return null;
        set('stopping');
        try{await stop();}finally{set('idle');}
        throw error;
      }
      if(transition!==owner)return null;
      set('recording');
      return route;
    },
    async pause(){
      if(phase!=='recording')return;
      const owner=set('pausing');
      try{await end();}finally{if(transition===owner)set('paused');}
    },
    async resume(options){
      if(phase!=='paused')return null;
      const owner=set('resuming');
      let route;
      try{route=await begin(options);}
      catch(error){
        if(transition!==owner)return null;
        set('paused');
        throw error;
      }
      if(transition!==owner)return null;
      set('recording');
      return route;
    },
    // Ends a pending open or the running capture, or waits for the one Pause flush still running, then stops.
    async finish(){
      if(!control.can('stop'))return false;set('stopping');
      try{await end();}finally{try{await stop();}finally{set('idle');}}
      return true;
    },
  };
  return control;
}
