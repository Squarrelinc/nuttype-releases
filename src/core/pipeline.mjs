import { applyVocabulary, categoryFor, lightCleanup, styleText, fitContext, isSensitive } from './text.mjs';
import { rewrite, cleanupPrompt, spellingList } from './llm.mjs';

// A recording shorter than this many seconds gets no language model: a sentence or two gains little and the model adds a wait.
export const MODEL_SECONDS = 5;

// `cloud` (desktop dictation only, with consent): async (payload, signal) => text. The payload never carries nearby
// text from other apps; on any failure the local result stands.
// `duration`: seconds of audio. Unknown counts as long.
// `off`: the user chose no cleanup model (Clean up with: Off). Light cleanup stays, and nothing is said about a missing model.
// `ready`: called right before the cleanup text goes to this computer's language model; it throws when the user chose
// something else meanwhile. Then light cleanup stays and its message is the warning.
export async function processText(raw, state, context = {}, signal, { cloud, duration, off, ready } = {}) {
  const { settings, dictionary, snippets, transforms }=state;
  let text=raw.trim(),warning='';
  const model=!(duration<MODEL_SECONDS);
  // A model already reported as unreachable (error.repeat) fails quietly: Settings shows it, and the words still arrive.
  const failed=error=>{if(signal?.aborted)throw error;if(!error.repeat)warning=error.message;};
  const category=categoryFor(context);
  const safeContext=isSensitive(context,settings)?{}:context;
  const exact=snippets.find(item=>item.trigger.trim().toLocaleLowerCase()===raw.replace(/[.!?]$/,'').trim().toLocaleLowerCase());
  if(exact)return {text:exact.expansion,raw,category,warning:''};
  if(settings.cleanup!=='none')text=lightCleanup(text);
  // No words (quiet room, or only fillers): nothing for a model to clean up or transform.
  if(!text)return {text:'',raw,category,warning:'No speech detected.'};
  if(settings.cleanup!=='none'&&model&&!off) {
    // The style for this kind of app is part of the cleanup, whichever model does it.
    const style=settings.appStyles[safeContext.app]??settings.styles[category];
    if(cloud){
      try{text=await cloud({level:settings.cleanup,language:settings.language,category,style,dictation:text,spellings:spellingList(dictionary)},signal);}
      catch(error){failed(error);}
    }else if(settings.llmUrl && settings.llmModel){
      try{text=await rewrite(text,cleanupPrompt(settings.cleanup,dictionary,{category,language:settings.language,...(settings.context?safeContext:{}),style}),settings,{signal,auto:true,ready});}
      catch(error){failed(error);}
    }else if(['medium','high'].includes(settings.cleanup))warning='Local language model is not configured. Applied light cleanup; original transcript preserved.';
  }
  const protectedSnippets=snippets.map((item,index)=>({...item,expansion:`\uE000nt${index}\uE001`}));
  text=applyVocabulary(text,dictionary,protectedSnippets);
  if(settings.cleanup!=='none')text=styleText(text,settings.appStyles[safeContext.app]??settings.styles[category],settings.language,dictionary);
  const restore=value=>value.replace(/\uE000nt(\d+)\uE001/gi,(_match,index)=>snippets[Number(index)].expansion);
  const transform=transforms.find(item=>item.id===settings.autoTransform);
  if(transform&&model){text=restore(text);try{text=await rewrite(text,transform.prompt,settings,{signal,auto:true});}catch(error){failed(error);}}
  if(safeContext.before && settings.context)text=fitContext(text,safeContext.before,safeContext.after,settings.language);
  text=restore(text);
  return {text,raw,category,warning};
}
