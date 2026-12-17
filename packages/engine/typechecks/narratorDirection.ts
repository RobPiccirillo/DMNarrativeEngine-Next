import type { NarratorRequest,NarratorSnapshot,NarratorScope } from '../src/contracts/narratorDirection.js';
import { isNarratorRequest,renderNarratorGuidance } from '../src/contracts/narratorDirection.js';

const request={ requestId:'00000000-0000-0000-0000-000000000000',expectedContentVersion:0,expectedScopeVersion:0,operation:{ type:'SetNarratorProfile',text:'Sparse prose.',classification:'narrator-guidance',confirmedNonFictional:true } } satisfies NarratorRequest;
const snapshot={ schemaVersion:1,profile:null,directions:[],scopeVersion:0,contentVersion:0 } satisfies NarratorSnapshot;
const scopes:readonly NarratorScope[]=['session','scene','next-turn'];
const validated:boolean=isNarratorRequest(request,'campaign');
const rendered:string=renderNarratorGuidance(snapshot);
void scopes; void validated; void rendered;
