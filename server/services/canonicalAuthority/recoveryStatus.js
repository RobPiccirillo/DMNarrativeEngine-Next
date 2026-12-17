import fs from 'node:fs';
import path from 'node:path';
import { createStorageCatalog } from '../canonicalAdoption/storageCatalog.js';
import { inspectAuthorityRecovery } from '../../repositories/live/AuthorityRouterRepository.js';
import { inspectSchemaUpgradeSource } from '../../repositories/live/SchemaUpgradeRepository.js';
import { verifyRecoveryEvidence } from '../canonicalAdoption/recoveryEvidence.js';
import { readStrictJson } from '../../lib/durablePublication.js';
import { canonical,digest,hash,fail } from '../../repositories/live/value.js';

const operations=[
    ['campaign-operations','host-shadow-operation-v1','conversion'],
    ['restore-operations','whole-generation-restore-v1','restore'],
    ['rollback-operations','whole-core-rollback-v1','rollback'],
    ['empty-campaign-operations','new-empty-campaign-operation-v1','initialization'],
    ['delete-operations','campaign-delete-operation-v1','delete'],
    ['schema-upgrade-operations','schema-upgrade-operation-v1','upgrade'],
    ['continuation-operations','canonical-continuation-v1','continuation'],
];
/** Operator discovery only. Never creates storage, repairs a receipt, reconciles
 * an effect or opens a gameplay capability. SQL remains the owner authority. */
export function createRecoveryStatus({ dataRoot,freeze }) {
    const root=path.resolve(dataRoot),catalog=createStorageCatalog(root);
    function inside(...parts) {
        let file=root;
        if(fs.existsSync(root) && fs.lstatSync(root).isSymbolicLink()) fail('recovery-status-symlink');
        for(const part of parts) {
            if(typeof part!=='string' || !/^[a-zA-Z0-9_.-]+$/.test(part) || part==='.' || part==='..') fail('unsafe-recovery-status-path');
            file=path.join(file,part); if(fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail('recovery-status-symlink');
        }
        return file;
    }
    function inspect(id) {
        if(typeof id!=='string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) fail('invalid-storage-key');
        const result={ format:'campaign-recovery-status-v1',storageKey:id,state:'recovery-only',adopted:null,gameplay:'closed',control:null,freeze:null,operations:[],blockers:[],automaticRepair:false,legacyFallback:false };
        const block=(component,error)=>{
            const code=error.code?.startsWith('SQLITE')?'live-database-recovery-required':error.code ?? error.message;
            result.blockers.push({ component,code:/^[a-zA-Z][a-zA-Z0-9-]+$/.test(code)?code:'recovery-inspection-failed' });
        };
        let entry,document;
        try { document=catalog.read(); entry=document?.entries.find(row=>row.storageKey===id); } catch(error) { block('catalog',error); }
        try { result.freeze=freeze.inspect(id); } catch(error) { block('freeze',error); }
        for(const [directory,format,kind] of operations) {
            try {
                const operationStorageKey=directory==='restore-operations'?(entry?.operationStorageKey ?? id):id;
                const parent=inside('authority',directory,operationStorageKey); if(!fs.existsSync(parent)) continue;
                for(const name of fs.readdirSync(parent).sort()) {
                    if(!/^[a-f0-9-]{36}$/.test(name)) fail('unclassified-recovery-operation');
                    const work=inside('authority',directory,operationStorageKey,name);
                    if(!fs.lstatSync(work).isDirectory()) fail('unclassified-recovery-operation');
                    const record=readStrictJson(inside('authority',directory,operationStorageKey,name,'operation.json'));
                    if(!record) fail('missing-recovery-operation-receipt');
                    const { digest:checksum,...body }=record;
                    if(operationStorageKey!==id && body.newStorageKey!==id) continue;
                    if(body.format!==format || body.storageKey!==operationStorageKey || body.requestId!==name || digest(body)!==checksum) fail('invalid-recovery-operation-receipt');
                    const incarnation=body.oldBinding?.incarnation ?? body.nextBinding?.incarnation ?? body.binding?.incarnation ?? body.incarnation;
                    const phase=body.phase ?? body.stage,stage=body.reshadow?.stage ?? body.abort?.stage ?? body.cutover?.stage ?? body.final?.stage ?? phase;
                    result.operations.push({ kind,requestId:name,phase,stage,digest:checksum,incarnation:incarnation ?? null,historical:Boolean(entry && incarnation && entry.incarnation!==incarnation),resumeRequired:!['ready','deleted','aborted','published','previewed'].includes(phase) });
                }
            } catch(error) { block(kind,error); }
        }
        if(result.blockers.some(row=>row.component==='catalog')) return result;
        if(!entry) {
            try {
                if(fs.existsSync(inside('authority',id+'.authority.json'))) fail('unbound-authority-evidence');
                if(document?.entries.some(row=>row.campaignId) || result.operations.length) fail('unknown-storage-incarnation');
                result.adopted=false; result.state='never-adopted-legacy'; result.gameplay='legacy';
            } catch(error) { block('binding',error); }
        } else if(!entry.campaignId) {
            result.adopted=false;
            if(entry.phase==='legacy-known') { result.state='never-adopted-legacy'; result.gameplay='legacy'; }
            else { result.state='initialization-incomplete'; result.adopted=null; }
        } else {
            result.adopted=true;
            if(['deleted','quarantined'].includes(entry.phase)) result.state=entry.phase==='deleted'?'deleted':'delete-incomplete';
            else try {
                const locator=catalog.inspect(id),binding=Object.fromEntries(['campaignId','adoptionDigest','incarnation','generation','nonce'].map(key=>[key,entry[key]]));
                if(locator.portable.nonce!==entry.nonce) fail('adopted-currentness-binding-mismatch');
                let inspection;
                try { inspection=inspectAuthorityRecovery({ file:locator.dbFile,binding }); }
                catch(error) {
                    if(error.code==='live-schema-history-mismatch') {
                        const old=inspectSchemaUpgradeSource({ file:locator.dbFile,binding });
                        if(old.version<23) { result.state='schema-upgrade-required'; result.schema={ version:old.version,targetVersion:23,inventoryDigest:old.digest }; }
                    }
                    throw error;
                }
                const { status,adoption,readiness,unresolved,backlog,originalSidecars }=inspection;
                result.control=status; result.unresolved=unresolved; result.shadowBacklog=backlog;
                const generationRoot=path.dirname(locator.dbFile),manifests=verifyRecoveryEvidence(path.join(generationRoot,'evidence'));
                if(!manifests.includes(adoption.manifest)) fail('missing-bound-adoption-source-evidence');
                if(readiness) {
                    const file=path.join(generationRoot,'evidence','readiness.json');
                    if(fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail('readiness-evidence-symlink');
                    if(canonical(readStrictJson(file))!==canonical(readiness)) fail('missing-bound-generation-readiness-evidence');
                    if(!manifests.includes(readiness.sourceDigest)) fail('missing-bound-final-source-evidence');
                }
                const sidecar=inside('authority',id+'.authority.json');
                if(fs.existsSync(sidecar)) {
                    const bytes=fs.readFileSync(sidecar),source='authority/'+id+'.authority.json';
                    if(!originalSidecars.some(row=>row.source===source && row.hash===hash(bytes) && row.bytes===bytes.length)) fail('unexplained-legacy-sidecar-drift');
                    result.legacySidecar='frozen-historical-input';
                } else result.legacySidecar='absent-original-not-selected-as-authority';
                if(entry.phase==='upgrading') result.state='upgrade-incomplete';
                else if(entry.phase==='restoring') result.state='restore-incomplete';
                else if(entry.phase==='adopting') result.state='publication-incomplete';
                else if(status.gate==='recovery' || status.gate==='frozen') result.state='prepared-frozen';
                else if(status.legacyAdapter) { result.state='adopted-legacy'; result.gameplay='adopted-legacy'; }
                else if(status.stage==='shadow') { result.state='shadow'; result.gameplay='legacy'; }
                else if(status.stage==='legacy' && status.epoch===1) { result.state='shadow-aborted'; result.gameplay='legacy'; }
                else { result.state=status.stage==='retired'?'retired':'sqlite-ready'; result.gameplay='sqlite'; }
                if(Object.values(unresolved).some(Boolean)) { result.state='operational-recovery-required'; result.gameplay='closed'; }
            } catch(error) { block('authority',error); }
        }
        if(result.blockers.length) {
            if(result.state!=='schema-upgrade-required') result.state='recovery-only';
            result.gameplay='closed';
        }
        if(result.freeze?.phase!=='open') result.gameplay='closed';
        return result;
    }
    return Object.freeze({ inspect });
}
