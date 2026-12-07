import assert from 'node:assert/strict';
import { rewrite, cleanupPrompt } from '../src/core/llm.mjs';
const settings={llmUrl:process.env.NUTTYPE_LLM_URL,llmModel:process.env.NUTTYPE_LLM_MODEL};
assert.ok(settings.llmUrl&&settings.llmModel,'Set local endpoint and model for real language-model verification.');
const cleaned=await rewrite('Um let us meet Thursday actually Friday at three. Please bring the NutType demo.',cleanupPrompt('medium',[{word:'NutType'}],{category:'work'}),settings);
assert.match(cleaned,/Friday/i);assert.doesNotMatch(cleaned,/Thursday|\bum\b/i);assert.match(cleaned,/NutType/);
const translated=await rewrite('Hello my friend. How are you today?','Translate into French. Return only translation.',settings);assert.match(translated,/bonjour|salut/i);
const prompt=await rewrite('I need a landing page for a local dictation app. It should be accessible. Use a green and cream palette.','Turn these thoughts into a structured AI prompt. Include goal and constraints. Return only the prompt.',settings);assert.match(prompt,/accessible|accessibility/i);assert.match(prompt,/green|cream/i);
console.log(JSON.stringify({cleanup:cleaned,translation:translated,prompt:prompt.slice(0,400)}));
