import fs from 'node:fs';
import path from 'node:path';
import { readRetainedLegacySource } from '../../repositories/live/AdoptedLegacyJournalRepository.js';
import { assetLocation } from '../../lib/legacyAssetReferences.js';
import { readRestoredGenerationAsset } from '../canonicalAuthority/generationAssets.js';
import { fail } from '../../repositories/live/value.js';
import { validateLifecycleSources } from '../lifecycleValidation.js';

/** Source bytes are the live legacy owner plus its SQL-owned P3 journal.
 * Canonical fictional projections are never used to manufacture this source. */
export function adoptedLegacySourceFiles({ dataRoot,sourceOwner,assetRoots={} }) {
    const safe=value=>typeof value==='string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
    if(sourceOwner?.format!=='adopted-legacy-source-owner-v1' || !safe(sourceOwner.storageKey) || !safe(sourceOwner.rootKey) || !safe(sourceOwner.binding?.generation)) fail('invalid-adopted-legacy-source-owner');
    const root=path.resolve(dataRoot),id=sourceOwner.storageKey;
    function checked(base,relative) {
        if(typeof relative!=='string' || relative.includes('\\') || relative.includes(':') || relative.split('/').some(part=>!part || part==='.' || part==='..')) fail('unsafe-legacy-source-path');
        let file=path.resolve(base);
        if(fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail('adopted-legacy-source-symlink');
        for(const part of relative.split('/')) { file=path.join(file,part); if(fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail('adopted-legacy-source-symlink'); }
        return file;
    }
    const generationRoot=checked(root,'live-campaigns/'+sourceOwner.rootKey+'/generations/'+sourceOwner.binding.generation),ownerRoot=checked(generationRoot,'legacy-owner');
    const evidence=()=>readRetainedLegacySource({ file:checked(generationRoot,'campaign.sqlite'),binding:sourceOwner.binding });
    function ownerFiles() {
        if(!fs.existsSync(ownerRoot) || !fs.lstatSync(ownerRoot).isDirectory()) fail('missing-adopted-legacy-owner');
        if(fs.existsSync(checked(ownerRoot,id+'.acceptance.json'))) fail('competing-adopted-legacy-journal-file');
        return fs.readdirSync(ownerRoot,{ withFileTypes:true });
    }
    return Object.freeze({
        entries:()=>[...ownerFiles(),{ name:id+'.acceptance.json',isFile:()=>true }],
        read:relative=>{
            if(!relative.startsWith('campaigns/'+id+'.')) return null;
            const name=relative.slice('campaigns/'.length);
            if(!/^[a-zA-Z0-9_.-]+$/.test(name)) fail('unsafe-legacy-source-path');
            if(name===id+'.acceptance.json') return evidence().journal;
            const file=checked(ownerRoot,name); return fs.existsSync(file)?fs.readFileSync(file):null;
        },
        asset:reference=>{
            const location=assetLocation(reference,id),restored=readRestoredGenerationAsset({ generationRoot,parentBackupDigest:evidence().assetSource,storageKey:id,reference });
            if(restored) return restored.bytes;
            const assetRoot=location.group==='portraits'?assetRoots.portraits:root;
            if(!assetRoot) fail('asset-root-required');
            const file=checked(assetRoot,location.relative); return fs.existsSync(file)?fs.readFileSync(file):null;
        },
        control:()=>{ const value=evidence(); return { head:value.head,version:value.version,fileVersion:value.fileVersion,legacyEpochs:value.legacyEpochs }; },
    });
}

export function assertAdoptedLegacySourceQuiescent(options) {
    const files=adoptedLegacySourceFiles(options),id=options.sourceOwner.storageKey,control=files.control();
    const read=suffix=>files.read('campaigns/'+id+suffix),lifecycle=validateLifecycleSources(read,{ legacyEpochs:control.legacyEpochs });
    if(!lifecycle.valid || lifecycle.unresolved) fail('adopted-legacy-source-recovery-required');
    const drafts=JSON.parse(read('.drafts.json').toString('utf8')),state=JSON.parse(read('.state.json').toString('utf8'));
    if(drafts.activeSetId || drafts.sets.some(set=>!['accepted','acknowledged','closed','discarded'].includes(set.state)) || state.messages.some(message=>message.pendingCommit || message.commitFailed || message.swipeSet)) fail('pending-draft-requires-explicit-legacy-resolution');
}
