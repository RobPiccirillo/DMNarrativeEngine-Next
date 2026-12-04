import { liveTransaction } from '../../db/liveCampaignDb.js';
import { CampaignRepository } from './CampaignRepository.js';
import { AuthorityRepository } from './AuthorityRepository.js';
import { coreFieldReadCapability } from './CoreFieldReadRepository.js';
import { createMutationService } from './MutationRepository.js';
import { canonical,hash,fail } from './value.js';
import { CoreSplitRepository } from './CoreSplitRepository.js';

export class HostControlRepository {
    constructor(db,campaign,{ guardWrite=()=>{} }={}) { this.db=db; this.campaign=campaign; this.guardWrite=guardWrite; }
    historical(request) {
        const row=this.db.prepare("SELECT semantic,semantic_digest,result FROM command_outcomes WHERE campaign=? AND domain='identity-control' AND mode='caller-key' AND logical_key=?").get(this.campaign,'control:'+request.requestId);
        if(!row) return null;
        if(hash(row.semantic)!==row.semantic_digest) fail('outcome-integrity-conflict');
        if(canonical(JSON.parse(row.semantic).command.payload.hostRequest)!==canonical(request)) fail('idempotency-key-reused');
        return { status:'duplicate',value:JSON.parse(row.result) };
    }
    read(alias) {
        const entity=coreFieldReadCapability(this.db,this.campaign).resolve(alias,'entity');
        const row=this.db.prepare('SELECT c.entity,c.controller,c.primary_pc,c.version,e.tombstone FROM entity_control c JOIN entities e ON e.campaign=c.campaign AND e.id=c.entity WHERE c.campaign=? AND c.entity=?').get(this.campaign,entity);
        if(!row || row.tombstone) fail('missing-canonical-control');
        return { entity:row.entity,controller:row.controller,primaryPc:Boolean(row.primary_pc),version:row.version };
    }
    snapshot() {
        const aliases=new CoreSplitRepository(this.db,this.campaign),binding=new CampaignRepository(this.db).binding(),authority=new AuthorityRepository(this.db,this.campaign).view('identity-control');
        const rows=this.db.prepare("SELECT e.id,c.controller,c.primary_pc,c.version FROM entities e JOIN entity_control c ON c.campaign=e.campaign AND c.entity=e.id WHERE e.campaign=? AND e.tombstone=0 AND e.kind IN('pc','npc','place','enemy') ORDER BY e.id").all(this.campaign);
        const controllers=Object.fromEntries(rows.map(row=>[aliases.alias(row.id,'entity'),{ entity:row.id,controller:row.controller,primaryPc:Boolean(row.primary_pc),version:row.version }]));
        const storage=Object.fromEntries(['campaignId','incarnation','generation','nonce'].map(key=>[key,binding[key]])),scope={ storage,formatEpoch:authority.formatEpoch,controllers };
        return { controllers,source:{ owner:authority.owner,formatEpoch:authority.formatEpoch,storage,version:'control-snapshot-v1:sha256:'+hash(canonical(scope)) } };
    }
    set(request,{ storage,expectedVersion,assertResidualCurrent }) {
        if(!request || Object.keys(request).some(key=>!['requestId','entity','controller','expectedControlVersion'].includes(key)) || typeof request.requestId!=='string' || !/^[a-f0-9-]{36}$/.test(request.requestId) || typeof request.entity!=='string' || !['human','engine','none'].includes(request.controller)) fail('invalid-host-control-request');
        return liveTransaction(this.db,()=>{
            const historical=this.historical(request); if(historical) return historical;
            if(!Number.isSafeInteger(request.expectedControlVersion) || request.expectedControlVersion<1) fail('invalid-host-control-request');
            this.guardWrite(); assertResidualCurrent();
            const current=this.read(request.entity),allocator=new CampaignRepository(this.db),authority=new AuthorityRepository(this.db,this.campaign).view('identity-control');
            if(current.version!==request.expectedControlVersion) fail('stale-control-version');
            const command={ campaignId:this.campaign,commandId:allocator.allocate('command',this.campaign),domainId:'identity-control',kind:'state.save',provenance:{ origin:'current-user-action',writerId:'host.manual-control' },expectedOwner:authority.owner,expectedFormatEpoch:authority.formatEpoch,expectedVersion:{ mode:'exact',version:expectedVersion },idempotency:{ mode:'caller-key',key:'control:'+request.requestId },payload:{ operations:[{ kind:'entity.set-control',entity:current.entity,controller:request.controller,expectedVersion:current.version }],legacySteps:[],hostRequest:request } };
            const trusted=new WeakSet([command]);
            return createMutationService({ db:this.db,authorize:actual=>trusted.has(actual),guardWrite:()=>{ this.guardWrite(); assertResidualCurrent(); } }).apply(command,storage);
        });
    }
}
