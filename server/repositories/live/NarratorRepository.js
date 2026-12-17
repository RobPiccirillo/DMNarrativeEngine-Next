import { transitionAuthority,projectAuthorityView } from '@narrative/engine/contracts/authorityTransition';
import { NARRATOR_LIMITS,isNarratorRequest,isNarratorSnapshot,narratorNeedsContinuityReview,renderNarratorGuidance } from '@narrative/engine/contracts/narratorDirection';
import { getEncoding } from 'js-tiktoken';
import { CampaignRepository } from './CampaignRepository.js';
import { AuthorityRepository } from './AuthorityRepository.js';
import { canonical,digest,hash,fail } from './value.js';

let encoder;
const tokenCount=text=>{ encoder ??= getEncoding('cl100k_base'); return encoder.encode(text).length; };
export class NarratorRepository {
    constructor(db,campaign) { Object.assign(this,{ db,campaign,allocator:new CampaignRepository(db) }); }
    control() {
        const row=this.db.prepare('SELECT * FROM narrator_authority WHERE campaign=?').get(this.campaign);
        const activated=this.db.prepare("SELECT id FROM provenance WHERE campaign=? AND writer='host.narrator-activation' LIMIT 1").get(this.campaign);
        if(Boolean(row)!==Boolean(activated)) fail('narrator-control-recovery-required');
        if(row && (!this.db.prepare('SELECT 1 FROM provenance WHERE campaign=? AND id=?').get(this.campaign,row.verification) || !this.scope())) fail('narrator-control-recovery-required');
        return row;
    }
    scope() { return this.db.prepare('SELECT * FROM narrator_scope_state WHERE campaign=?').get(this.campaign); }
    version() { return `narrator-v1:${this.scope()?.content_revision ?? 0}`; }
    view() {
        const row=this.control(),core=new AuthorityRepository(this.db,this.campaign).view('narrative-evidence');
        return { owner:row?.owner ?? 'sqlite.narrator',formatEpoch:row?.epoch ?? 2,stage:row?.stage ?? 'uninitialized',writable:core?.writable && ['sqlite','retired'].includes(core.stage) };
    }
    active() {
        this.control();
        const scope=this.scope(),profile=this.db.prepare('SELECT * FROM narrator_profiles WHERE campaign=?').get(this.campaign);
        const directions=[];
        if(scope) for(const [kind,token] of [['session',scope.session],['scene',scope.scene],['next-turn',null]]) {
            directions.push(...this.db.prepare("SELECT * FROM narrator_directions WHERE campaign=? AND status='active' AND kind='guidance' AND scope=? AND scope_token IS ? ORDER BY ordinal LIMIT 9").all(this.campaign,kind,token));
        }
        if(directions.length>NARRATOR_LIMITS.activeDirections || profile && hash(profile.text)!==profile.body_hash || directions.some(row=>hash(row.text)!==row.body_hash)) fail('narrator-content-recovery-required');
        return { schemaVersion:1,profile:profile?.approved?{ id:profile.id,version:profile.version,text:profile.text }:null,directions:directions.map(row=>({ id:row.id,version:row.version,text:row.text,scope:row.scope,scopeToken:row.scope_token })),scopeVersion:scope?.version ?? 0,contentVersion:scope?.content_revision ?? 0 };
    }
    projection() {
        const snapshot=this.active(),scope=this.scope();
        return { available:Boolean(this.view().writable),source:{ owner:'sqlite.narrator',version:this.version(),storage:this.allocator.binding() },snapshot,scope:scope?{ scene:scope.scene,session:scope.session }:null,importPreview:this.db.prepare('SELECT id,text,version,source,body_hash FROM narrator_profiles WHERE campaign=? AND approved=0').get(this.campaign) ?? null,defaultPolicy:'empty-additive',classification:{ authority:'working-data',trust:'active-trusted-ooc-meta-direction' } };
    }
    page({ after=0,limit=50,pending=false }={}) {
        if(!Number.isSafeInteger(after) || after<0 || !Number.isSafeInteger(limit) || limit<1 || limit>100) fail('invalid-narrator-page');
        if(typeof pending!=='boolean') fail('invalid-narrator-page');
        const rows=this.db.prepare(pending?"SELECT * FROM narrator_directions WHERE campaign=? AND status='pending' AND kind='continuity-request' AND scope IS NULL AND scope_token IS NULL AND ordinal>? ORDER BY ordinal LIMIT ?":'SELECT * FROM narrator_directions WHERE campaign=? AND ordinal>? ORDER BY ordinal LIMIT ?').all(this.campaign,after,limit);
        return { records:rows,next:rows.at(-1)?.ordinal ?? after };
    }
    prepare(request) {
        if(!isNarratorRequest(request,this.campaign)) fail('invalid-narrator-request');
        const snapshot=this.active(),op=request.operation;
        if(request.expectedContentVersion!==snapshot.contentVersion || request.expectedScopeVersion!==snapshot.scopeVersion) fail('narrator-version-conflict');
        if('text' in op && !narratorNeedsContinuityReview(op)) {
            const candidate=structuredClone(snapshot);
            if(op.type==='SetNarratorProfile') candidate.profile={ id:'preview',version:0,text:op.text };
            else {
                if(candidate.directions.length>=NARRATOR_LIMITS.activeDirections) fail('narrator-active-limit');
                candidate.directions.push({ id:'preview',version:0,text:op.text,scope:op.scope,scopeToken:null });
            }
            if(tokenCount(renderNarratorGuidance(candidate))>NARRATOR_LIMITS.guidanceTokens) fail('narrator-token-budget-exceeded');
        }
        if('text' in op && narratorNeedsContinuityReview(op) && (!op.text.trim() || op.text.length>NARRATOR_LIMITS.directionCharacters)) fail('continuity-request-text-limit');
        return { contentVersion:snapshot.contentVersion,scopeVersion:snapshot.scopeVersion,digest:digest(snapshot) };
    }
    prepareBinding() {
        const snapshot=this.active();
        if(tokenCount(renderNarratorGuidance(snapshot))>NARRATOR_LIMITS.guidanceTokens) fail('narrator-token-budget-exceeded');
        return { contentVersion:snapshot.contentVersion,scopeVersion:snapshot.scopeVersion,digest:digest(snapshot) };
    }
    binding(draft,required=false) {
        const row=this.db.prepare('SELECT b.*,p.semantic,p.writer,p.origin FROM narrator_turn_bindings b JOIN provenance p ON p.campaign=b.campaign AND p.id=b.provenance WHERE b.campaign=? AND b.draft=?').get(this.campaign,draft);
        if(!row) { if(required) fail('narrator-binding-required'); return null; }
        const snapshot=JSON.parse(row.snapshot),proof=JSON.parse(row.semantic);
        const parents=this.db.prepare("SELECT result FROM command_outcomes WHERE campaign=? AND command_id=? AND domain='draft-messages' AND semantic_format='mutation-command-v1'").all(this.campaign,row.begin_command);
        const parent=parents.length===1?JSON.parse(parents[0].result).narratorBinding:null;
        if(!isNarratorSnapshot(snapshot,this.campaign) || digest(snapshot)!==row.snapshot_hash || snapshot.scopeVersion!==row.scope_version || snapshot.contentVersion!==row.content_version || proof.draft!==draft || proof.beginCommand!==row.begin_command || proof.snapshotDigest!==row.snapshot_hash || row.writer!=='host.narrator-binding' || row.origin!=='current-user-action' || typeof proof.generation!=='string' || parent?.digest!==row.snapshot_hash || parent.provenanceId!==row.provenance || canonical(parent.snapshot)!==row.snapshot) fail('narrator-binding-recovery-required');
        return { draftId:draft,digest:row.snapshot_hash,snapshot,provenanceId:row.provenance,generation:proof.generation,usable:proof.generation===this.allocator.binding().generation };
    }
    bind(command,prepared,boundary=()=>{}) {
        if(command.kind!=='draft.begin' || command.domainId!=='draft-messages' || command.provenance.origin!=='current-user-action' || command.provenance.writerId!=='host.lifecycle') fail('narrator-bind-host-required');
        const snapshot=this.active();
        if(!prepared || prepared.contentVersion!==snapshot.contentVersion || prepared.scopeVersion!==snapshot.scopeVersion || prepared.digest!==digest(snapshot)) fail('narrator-version-conflict');
        this.activate(command,this.allocator.allocate('evidence',this.campaign));
        const draft=command.payload.set.id,provenance=this.allocator.allocate('evidence',this.campaign),snapshotDigest=digest(snapshot),generation=this.allocator.binding().generation;
        this.db.prepare('INSERT INTO provenance VALUES (?,?,?,?,?,?)').run(this.campaign,provenance,null,'current-user-action','host.narrator-binding',canonical({ draft,snapshotDigest,generation,beginCommand:command.commandId }));
        this.db.prepare('INSERT INTO narrator_turn_bindings VALUES (?,?,1,?,?,?,?,?,?)').run(this.campaign,draft,snapshot.scopeVersion,snapshot.contentVersion,canonical(snapshot),snapshotDigest,provenance,command.commandId);
        boundary('narrator-binding');
        for(const direction of snapshot.directions.filter(row=>row.scope==='next-turn')) {
            if(this.db.prepare("UPDATE narrator_directions SET status='consumed',consumed_draft=?,terminal_reason='initial-draft-binding',version=version+1 WHERE campaign=? AND id=? AND status='active' AND version=?").run(draft,this.campaign,direction.id,direction.version).changes!==1) fail('narrator-consumption-conflict');
        }
        this.db.prepare('UPDATE narrator_scope_state SET content_revision=content_revision+1,provenance=? WHERE campaign=?').run(provenance,this.campaign);
        boundary('narrator-consumed');
        return { draftId:draft,digest:snapshotDigest,snapshot,provenanceId:provenance,generation,usable:true };
    }
    activate(command,provenance) {
        if(this.control()) return;
        let state;
        const steps=[{ type:'initialize',legacyOwner:'legacy-runtime',formatEpoch:1 },{ type:'begin-shadow',newOwner:'sqlite.narrator' },{ type:'verify',verification:{ type:'canonical',kind:'evidence',id:provenance } },{ type:'prepare-cutover' },{ type:'commit-cutover',nextFormatEpoch:2 }];
        for(const step of steps) {
            const result=transitionAuthority(state,'narrator-direction',step.type==='initialize'?step:{ ...step,expectedOwner:projectAuthorityView(state).owner,expectedFormatEpoch:state.formatEpoch });
            if(result.status!=='transitioned') fail('narrator-transition-rejected'); state=result.state;
        }
        this.db.prepare('INSERT INTO provenance VALUES (?,?,?,?,?,?)').run(this.campaign,provenance,null,'migration','host.narrator-activation',canonical({ schemaVersion:23,storage:this.allocator.binding(),command:command.commandId,verification:state.verification }));
        this.db.prepare('INSERT INTO narrator_authority VALUES (?,1,?,?,?,?,1,?,0,NULL,NULL)').run(this.campaign,'narrator-direction','sqlite.narrator','sqlite',state.formatEpoch,provenance);
        this.db.prepare('INSERT INTO narrator_scope_state VALUES (?,1,?,?,1,1,1,?)').run(this.campaign,this.allocator.allocate('narrator-session',this.campaign),this.allocator.allocate('narrator-scene',this.campaign),provenance);
    }
    change(command,provenance) {
        const { request,prepared }=command.payload;
        if(!isNarratorRequest(request,this.campaign) || command.kind!=='narrator.command') fail('invalid-narrator-command');
        const before=this.active();
        if(request.expectedContentVersion!==before.contentVersion || request.expectedScopeVersion!==before.scopeVersion || prepared?.digest!==digest(before) || prepared.contentVersion!==before.contentVersion || prepared.scopeVersion!==before.scopeVersion) fail('narrator-version-conflict');
        this.activate(command,this.allocator.allocate('evidence',this.campaign));
        const scope=this.scope(),op=request.operation;
        let id=null;
        if('text' in op && narratorNeedsContinuityReview(op)) {
            id=this.add(op.text,'continuity-request',null,null,scope,provenance);
        } else if(op.type==='SetNarratorProfile') {
            const prior=this.db.prepare('SELECT id FROM narrator_profiles WHERE campaign=?').get(this.campaign);
            id=prior?.id ?? this.allocator.allocate('narrator-profile',this.campaign);
            this.db.prepare("INSERT INTO narrator_profiles(campaign,id,schema_version,text,version,provenance,source,body_hash) VALUES (?,?,1,?,1,?,'user',?) ON CONFLICT(campaign) DO UPDATE SET text=excluded.text,version=narrator_profiles.version+1,provenance=excluded.provenance,source='user',body_hash=excluded.body_hash,approved=1").run(this.campaign,id,op.text,provenance,hash(op.text));
        } else if(op.type==='AddTemporaryDirection') {
            id=this.add(op.text,'guidance',op.scope,op.scope==='scene'?scope.scene:op.scope==='session'?scope.session:null,scope,provenance);
        } else if(op.type==='BeginNarratorScene' || op.type==='EndNarratorSession') {
            for(const [kind,token] of [['scene',scope.scene],...(op.type==='EndNarratorSession'?[['session',scope.session]]:[])]) this.db.prepare("UPDATE narrator_directions SET status='expired',terminal_reason='scope-boundary',version=version+1 WHERE campaign=? AND status='active' AND kind='guidance' AND scope=? AND scope_token=?").run(this.campaign,kind,token);
            this.db.prepare('UPDATE narrator_scope_state SET scene=?,session=?,version=version+1 WHERE campaign=?').run(this.allocator.allocate('narrator-scene',this.campaign),op.type==='EndNarratorSession'?this.allocator.allocate('narrator-session',this.campaign):scope.session,this.campaign);
        } else {
            id=op.directionId;
            const row=this.db.prepare('SELECT * FROM narrator_directions WHERE campaign=? AND id=?').get(this.campaign,id);
            if(!row || row.version!==op.expectedRowVersion || !['active','pending'].includes(row.status)) fail('narrator-row-version-conflict');
            if(op.type==='ConfirmContinuityRequest') {
                if(row.kind!=='continuity-request' || row.status!=='pending') fail('not-pending-continuity');
                this.db.prepare('UPDATE narrator_directions SET confirmation=?,version=version+1 WHERE campaign=? AND id=?').run(provenance,this.campaign,id);
            } else {
                if(op.type==='DismissContinuityRequest' && row.kind!=='continuity-request') fail('not-pending-continuity');
                this.db.prepare("UPDATE narrator_directions SET status='removed',terminal_reason=?,version=version+1 WHERE campaign=? AND id=?").run(op.type==='DismissContinuityRequest'?'dismissed':'removed',this.campaign,id);
            }
        }
        this.db.prepare('UPDATE narrator_scope_state SET content_revision=content_revision+1,provenance=? WHERE campaign=?').run(provenance,this.campaign);
        const snapshot=this.active();
        if(snapshot.directions.length>NARRATOR_LIMITS.activeDirections) fail('narrator-active-limit');
        return { id,contentVersion:snapshot.contentVersion,scopeVersion:snapshot.scopeVersion,pending:'text' in op && narratorNeedsContinuityReview(op) };
    }
    add(text,kind,scope,token,state,provenance) {
        const id=this.allocator.allocate('narrator-direction',this.campaign);
        this.db.prepare('INSERT INTO narrator_directions VALUES (?,?,1,?,?,?,?,?,?,?,1,?,NULL,NULL,NULL)').run(this.campaign,id,kind,text,hash(text),scope,token,kind==='guidance'?'active':'pending',state.next_ordinal,provenance);
        this.db.prepare('UPDATE narrator_scope_state SET next_ordinal=next_ordinal+1 WHERE campaign=?').run(this.campaign);
        return id;
    }
    latch(command) {
        const row=this.control();
        let state={ domainId:'narrator-direction',legacyOwner:'legacy-runtime',newOwner:'sqlite.narrator',stage:row.stage,formatEpoch:row.epoch,firstNewOwnerWrite:Boolean(row.first_write),verification:{ type:'canonical',kind:'evidence',id:row.verification } };
        if(state.stage==='sqlite') for(const type of ['mark-new-owner-write','retire']) {
            const result=transitionAuthority(state,'narrator-direction',{ type,expectedOwner:'sqlite.narrator',expectedFormatEpoch:state.formatEpoch });
            if(result.status!=='transitioned') fail('narrator-transition-rejected'); state=result.state;
        }
        this.db.prepare("UPDATE narrator_authority SET stage='retired',first_write=1,first_command=COALESCE(first_command,?),control_revision=control_revision+1 WHERE campaign=?").run(command.commandId,this.campaign);
    }
}
