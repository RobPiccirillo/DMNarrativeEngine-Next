import { extractIndexKeywords,extractNPCNames,extractWitnessesHeuristic,extractKeywordStrengths,extractNPCStrengths,estimateImportance } from '../lib/nlp.js';

/** Pure derived index metadata, shared by legacy and canonical maintenance. */
export function archiveEditIndex({ sceneId,userContent,assistantContent,existing,timestamp=Date.now() }) {
    const combinedText=`${userContent}\n${assistantContent}`,keywords=extractIndexKeywords(combinedText);
    const { witnesses,mentioned }=extractWitnessesHeuristic(extractNPCNames(assistantContent),userContent,assistantContent);
    return { sceneId,timestamp:existing?.timestamp ?? timestamp,keywords,keywordStrengths:extractKeywordStrengths(combinedText,keywords),npcsMentioned:mentioned,witnesses,npcStrengths:extractNPCStrengths(assistantContent,[...mentioned,...witnesses]),importance:typeof existing?.importance==='number' && existing.importance>=1 && existing.importance<=10?existing.importance:estimateImportance(combinedText),userSnippet:userContent.slice(0,120) };
}
