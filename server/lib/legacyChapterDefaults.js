export function createDefaultChapter(chapterId,title,sceneRangeStart,sceneCount=0) {
    return { chapterId,title,sceneRange:[sceneRangeStart,sceneRangeStart],sceneIds:[],summary:'',keywords:[],npcs:[],majorEvents:[],unresolvedThreads:[],tone:'',themes:[],sceneCount };
}
