import { useAppStore } from '../../../store/useAppStore';
import { rememberStateSaveToken } from '../../../store/campaignStateTransport';
import { FIXTURE_CAMPAIGN_ID } from '../../../services/turn/__tests__/baseAppGate/fixture';
import { runScenario } from './runScenario';
import type { RunOptions } from './runScenario';
import type { EvalScenario } from './types';
import type { CampaignState } from '../../../store/campaignStore';
import type { CanonicalStateSaveToken } from '../../../store/campaignStateTransport';
import type { NPCEntry,ArchiveIndexEntry } from '../../../types';
import { inventoryLines } from '../../../utils/inventoryLines';
// @ts-expect-error The native Node host fixture is intentionally outside the frontend compilation.
import { createNativeSmokeCampaign } from '../../../../scripts/phase4/native-smoke-campaign.mjs';

type NativeCampaign={ fetch:typeof fetch; close:()=>Promise<void>; index:()=>ArchiveIndexEntry[]; state:()=>CampaignState; token:()=>CanonicalStateSaveToken; npcs:()=>NPCEntry[]; verifyAccepted:(id:string)=>Promise<void>; accepted:{ accepted:boolean;acceptedHash:string;reopenHash:string }[] };

/** Keeps the production runner, provider transport and seven inputs unchanged;
 * substitutes a converted disposable host for every campaign API request. */
export async function runNativeScenario(scenario:EvalScenario,options:RunOptions) {
    let native:NativeCampaign | undefined;
    try {
        const result=await runScenario(scenario,{ ...options,nativeCampaign:{
            fetch:(input,init)=>{ if(!native) throw new Error('native-campaign-not-initialized'); return native.fetch(input,init); },
            initialize:async()=>{
                const store=useAppStore.getState();
                // Authored structured fixture facts, never inferred by adoption
                // from the old harness's free-form inventory string.
                const items=[{ id:'smoke-sword',name:'A worn sword',qty:1 },{ id:'smoke-draught',name:'A healing draught',qty:1 }];
                const player=store.context.playerCharacter ?? { id:'smoke-player',name:'Kael',isPC:true,condition:'healthy' as const };
                const locations=store.locationLedger.length?store.locationLedger:[{ id:'smoke-courtyard',name:'Courtyard',aliases:'courtyard, guardhouse',description:'The courtyard gate and adjacent guardhouse.',features:['courtyard gate','guardhouse'],connections:[],knowledge:'visited' as const,firstSeenScene:'000',lastSeenScene:'000',source:'manual' as const }];
                const context={ ...store.context,playerCharacter:player,currentPlaceId:store.context.currentPlaceId ?? locations[0].id,currentFeature:store.context.currentFeature ?? 'courtyard gate',inventoryItems:items,inventory:inventoryLines(items) };
                native=await createNativeSmokeCampaign({ id:FIXTURE_CAMPAIGN_ID,state:{ context,messages:store.messages,condenser:store.condenser,pinnedExcerpts:store.pinnedExcerpts,onStageNpcIds:store.onStageNpcIds },npcs:store.npcLedger,locations,index:store.archiveIndex,chapters:store.chapters,register:store.divergenceRegister,lore:store.loreChunks });
                const state=native!.state(); rememberStateSaveToken(FIXTURE_CAMPAIGN_ID,native!.token());
                useAppStore.setState({ context:state.context,messages:state.messages,locationLedger:locations,npcLedger:native!.npcs(),archiveIndex:native!.index(),inventoryItems:state.context.inventoryItems,playerCharacter:state.context.playerCharacter ?? null,characterProfileData:state.context.characterProfileData });
            },
            index:()=>native?.index() ?? [],verifyAccepted:id=>native!.verifyAccepted(id),
        } });
        return { ...result,nativeAcceptances:[...native!.accepted] };
    } finally { rememberStateSaveToken(FIXTURE_CAMPAIGN_ID,null); await native?.close(); }
}
