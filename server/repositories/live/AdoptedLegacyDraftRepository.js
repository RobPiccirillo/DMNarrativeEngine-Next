import { AdoptedLegacyFileRepository } from './AdoptedLegacyFileRepository.js';
import { byteVersion,readExact,parseStrictJson } from '../../lib/durablePublication.js';
import { createLegacyDraftRepository } from '../../services/legacyDraftRepository.js';
import { assertSafeCanonicalInput } from '../../services/canonicalAdoption/source.js';
import { AdoptedLegacyJournalRepository } from './AdoptedLegacyJournalRepository.js';
import { canonical,hash,fail } from './value.js';

/** Recoverable P3 file publication. SQL alone owns consumed transition results. */
export class AdoptedLegacyDraftRepository {
    constructor(db,campaign,{ file,directory,storageId,campaignInstance,lookup={},guardWrite=()=>{},boundary=()=>{},assertCurrent=()=>{} }) {
        Object.assign(this,{ db,campaign,file,lookup,guardWrite,boundary,assertCurrent });
        this.journal=new AdoptedLegacyJournalRepository(db,campaign,{ guardWrite });
        this.files=new AdoptedLegacyFileRepository(db,campaign,{ directory,storageId,guardWrite,boundary });
        this.repository=createLegacyDraftRepository({ directory,storageId,campaignInstance,guardWrite,
            storage:{ read:()=>this.read(),version:()=>byteVersion(readExact(file)),write:bytes=>this.write(bytes) } });
    }
    key(id) { if(typeof id!=='string' || !/^[a-f0-9-]{36}$/.test(id)) fail('invalid-transition-id'); return 'legacy-lifecycle:'+id; }
    receipt(id) {
        const imported=this.db.prepare('SELECT semantic,result FROM draft_transitions WHERE campaign=? AND operation_key=?').get(this.campaign,id);
        if(imported) return { id,request:imported.semantic,result:JSON.parse(imported.result) };
        const row=this.db.prepare("SELECT semantic,semantic_digest,result FROM command_outcomes WHERE campaign=? AND domain='draft-messages' AND logical_key=? AND semantic_format='legacy-draft-transition-v1'").get(this.campaign,this.key(id));
        if(!row) return null;
        if(hash(row.semantic)!==row.semantic_digest) fail('outcome-integrity-conflict');
        return { id,request:row.semantic,result:JSON.parse(row.result) };
    }
    read() {
        this.journal.owner(); this.journal.control();
        if(this.lookup.transitionId===undefined || !this.receipt(this.lookup.transitionId)) this.recover();
        const document=parseStrictJson(readExact(this.file));
        if(!document) fail('missing-adopted-legacy-drafts');
        // Source-file receipts are evidence only, including on the first rollback read.
        document.transitions=[];
        if(this.lookup.transitionId!==undefined) {
            const receipt=this.receipt(this.lookup.transitionId);
            if(receipt) document.transitions.push(receipt);
        }
        return Buffer.from(JSON.stringify(document));
    }
    write(bytes) {
        const document=parseStrictJson(bytes); assertSafeCanonicalInput(document);
        const transitions=document.transitions ?? [],fresh=transitions.filter(row=>!this.receipt(row.id));
        if(fresh.length!==1) fail('one-draft-transition-required');
        const transition=fresh[0],key=this.key(transition.id);
        let request; try { request=JSON.parse(transition.request); } catch { fail('invalid-lifecycle-request'); }
        assertSafeCanonicalInput(request);
        if(request.transitionId!==transition.id || canonical(request)!==transition.request) fail('invalid-lifecycle-request');
        delete document.transitions;
        const after=Buffer.from(JSON.stringify(document,null,2)),sourceVersion=byteVersion(readExact(this.file));
        this.files.publish({ target:'.drafts.json',domain:'draft-messages',format:'legacy-draft-transition-v1',key,semantic:transition.request,result:transition.result,after,expectedVersion:sourceVersion,assertCurrent:this.assertCurrent });
    }
    recover() { this.files.recover(); }
    load() { return this.repository.load(); }
    save(version,document) { return this.repository.save(version,document); }
}
