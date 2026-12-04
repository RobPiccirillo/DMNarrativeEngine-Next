/** Existing legacy presentation parser, shared by source and adopted-legacy owners. */
export function legacyScenesByIds(raw,ids) {
    const result=[];
    for(const block of raw.split(/^(?=## SCENE )/m)) {
        const match=block.match(/^## SCENE (\d+)/); if(!match) continue;
        const sceneId=match[1].padStart(3,'0');
        if(ids.includes(sceneId)) result.push({ sceneId,content:block.trim() });
    }
    return result;
}
