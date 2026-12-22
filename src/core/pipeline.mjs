import { applyVocabulary, categoryFor, lightCleanup, styleText, fitContext, isSensitive } from './text.mjs';
import { rewrite, cleanupPrompt, spellingList } from './llm.mjs';

// `cloud` (desktop dictation only, with consent): async (payload, signal) => text. The payload never carries nearby
// text from other apps; on any failure the local result stands.
export async function processText(raw, state, context = {}, signal, { cloud } = {}) {
  const { settings, dictionary, snippets, transforms }=state;
  let text=raw.trim(),warning='';
  const category=categoryFor(context);
  const safeContext=isSensitive(context,settings)?{}:context;
  const exact=snippets.find(item=>item.trigger.trim().toLocaleLowerCase()===raw.replace(/[.!?]$/,'').trim().toLocaleLowerCase());
  if(exact)return {text:exact.expansion,raw,category,warning:''};
  if(settings.cleanup!=='none')text=lightCleanup(text);
  // No words (quiet room, or only fillers): nothing for a model to clean up or transform.
  if(!text)return {text:'',raw,category,warning:'No speech detected.'};
  if(settings.cleanup!=='none') {
    if(cloud){
      const style=settings.appStyles[safeContext.app]??settings.styles[category];
      try{text=await cloud({level:settings.cleanup,language:settings.language,category,style,dictation:text,spellings:spellingList(dictionary)},signal);}
      catch(error){if(signal?.aborted)throw error;warning=error.message;}
    }else if(settings.llmUrl && settings.llmModel){
      try{text=await rewrite(text,cleanupPrompt(settings.cleanup,dictionary,{category,language:settings.language,...(settings.context?safeContext:{})}),settings,{signal});}
      catch(error){if(signal?.aborted)throw error;warning=error.message;}
    }else if(['medium','high'].includes(settings.cleanup))warning='Local language model is not configured. Applied light cleanup; original transcript preserved.';
  }
  const protectedSnippets=snippets.map((item,index)=>({...item,expansion:`\uE000nt${index}\uE001`}));
  text=applyVocabulary(text,dictionary,protectedSnippets);
  if(settings.cleanup!=='none')text=styleText(text,settings.appStyles[safeContext.app]??settings.styles[category],settings.language,dictionary);
  const restore=value=>value.replace(/\uE000nt(\d+)\uE001/gi,(_match,index)=>snippets[Number(index)].expansion);
  const transform=transforms.find(item=>item.id===settings.autoTransform);
  if(transform){text=restore(text);try{text=await rewrite(text,transform.prompt,settings,{signal});}catch(error){if(signal?.aborted)throw error;warning=error.message;}}
  if(safeContext.before && settings.context)text=fitContext(text,safeContext.before,safeContext.after,settings.language);
  text=restore(text);
  return {text,raw,category,warning};
}
