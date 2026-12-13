import fs from 'node:fs';
import path from 'node:path';
import { validateSnapshot } from '../campaignMigration/snapshot.js';
import { parseStrictJson } from '../../lib/durablePublication.js';
import { canonical,digest,fail,CORE_DOMAINS } from '../../repositories/live/value.js';
import { parseStableId } from '@narrative/engine/contracts/identity';

/** Source evidence is a complete sealed snapshot, including its required objects. */
export function verifyRecoveryEvidence(evidenceRoot) {
    const manifests=[];
    function walk(directory) {
        if(!fs.existsSync(directory) || fs.lstatSync(directory).isSymbolicLink()) fail('invalid-recovery-evidence-root');
        const genesisFile=path.join(directory,'genesis.json');
        if(fs.existsSync(genesisFile)) {
            if(fs.lstatSync(genesisFile).isSymbolicLink()) fail('recovery-evidence-symlink');
            const value=parseStrictJson(fs.readFileSync(genesisFile)),{ digest:checksum,...body }=value ?? {};
            if(value?.format!=='canonical-empty-genesis-v1' || !parseStableId(value.campaignId,'campaign') || digest(body)!==checksum || canonical(value.domains)!==canonical(CORE_DOMAINS) || value.head!==null || canonical(value.source)!==canonical({ kind:'new-empty',historicalSources:0 })) fail('invalid-canonical-genesis-evidence');
            manifests.push(checksum);
        }
        const manifestFile=path.join(directory,'manifest.json');
        if(fs.existsSync(manifestFile)) {
            const value=parseStrictJson(fs.readFileSync(manifestFile));
            if(value?.tool==='phase2.v1') { manifests.push(validateSnapshot(directory,{ canonicalSource:true }).digest); return; }
        }
        for(const entry of fs.readdirSync(directory,{ withFileTypes:true })) {
            if(entry.isSymbolicLink()) fail('recovery-evidence-symlink');
            if(entry.isDirectory()) walk(path.join(directory,entry.name));
        }
    }
    walk(evidenceRoot);
    if(!manifests.length) fail('missing-sealed-source-evidence');
    return manifests.sort();
}
