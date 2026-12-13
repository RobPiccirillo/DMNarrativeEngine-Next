import fs from 'node:fs';
import path from 'node:path';
import { publishDurable } from '../../lib/durablePublication.js';
import { openVerifiedCutoverReadiness } from '../../repositories/live/CutoverRepository.js';
import { openVerifiedRestoreReadiness } from '../../repositories/live/RestoreReadinessRepository.js';
import { openVerifiedLegacyReadiness } from '../../repositories/live/RollbackRepository.js';
import { openEmptyGenesisReadiness } from '../../repositories/live/GenesisRepository.js';
import { openSchemaUpgradeReadiness } from '../../repositories/live/SchemaUpgradeRepository.js';
import { openCopyReadiness } from '../../repositories/live/CampaignCopyRepository.js';
import { canonical,digest,hash,fail } from '../../repositories/live/value.js';

export function publishWholeCoreReadiness({ generationRoot,binding,sourceDigest,preProof,cutoverProof,previousEvidence,assertCurrent }) {
    if(!path.isAbsolute(generationRoot) || typeof assertCurrent!=='function') fail('readiness-generation-fence-required');
    const directory=path.join(generationRoot,'evidence'),file=path.join(directory,'readiness.json');
    for(const target of [generationRoot,directory,file]) if(fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) fail('readiness-evidence-symlink');
    const body={ format:'whole-core-readiness-v1',binding,sourceDigest,preProof,cutoverProof },bytes=Buffer.from(canonical({ ...body,digest:digest(body) }));
    assertCurrent();
    const current=fs.existsSync(file)?fs.readFileSync(file):null;
    if(current && !current.equals(bytes)) {
        if(!Buffer.isBuffer(previousEvidence) || !current.equals(previousEvidence)) fail('readiness-evidence-publication-conflict');
        const history=path.join(directory,'history'),previous=path.join(history,'readiness-'+hash(previousEvidence)+'.json');
        for(const target of [history,previous]) if(fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) fail('readiness-evidence-symlink');
        fs.mkdirSync(history,{ recursive:true });
        if(fs.existsSync(previous)) { if(!fs.readFileSync(previous).equals(previousEvidence)) fail('readiness-history-conflict'); }
        else publishDurable(previous,previousEvidence);
    }
    if(!current || !current.equals(bytes)) publishDurable(file,bytes);
    return openVerifiedCutoverReadiness({ file:path.join(generationRoot,'campaign.sqlite'),binding,proof:cutoverProof,preProof,assertCurrent });
}

export function publishRestoredReadiness({ generationRoot,binding,sourceDigest,parentBackupDigest,preProof,restoreProof,previousEvidence,assertCurrent }) {
    if(!path.isAbsolute(generationRoot) || typeof assertCurrent!=='function' || !Buffer.isBuffer(previousEvidence)) fail('readiness-generation-fence-required');
    const file=path.join(generationRoot,'evidence','readiness.json');
    for(const target of [generationRoot,path.dirname(file),file]) if(fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) fail('readiness-evidence-symlink');
    const body={ format:'whole-core-readiness-v1',binding,sourceDigest,kind:'snapshot-restore',parentBackupDigest,preProof,cutoverProof:restoreProof },bytes=Buffer.from(canonical({ ...body,digest:digest(body) }));
    assertCurrent();
    const current=fs.existsSync(file)?fs.readFileSync(file):null;
    if(!current || !current.equals(bytes) && !current.equals(previousEvidence)) fail('readiness-evidence-publication-conflict');
    if(!current.equals(bytes)) publishDurable(file,bytes);
    return openVerifiedRestoreReadiness({ file:path.join(generationRoot,'campaign.sqlite'),binding,sourceDigest,parentBackupDigest,preProof,restoreProof,assertCurrent });
}

export function publishLegacyReadiness({ generationRoot,binding,sourceDigest,preProof,legacyProof,previousEvidence,assertCurrent }) {
    if(!path.isAbsolute(generationRoot) || typeof assertCurrent!=='function' || !Buffer.isBuffer(previousEvidence)) fail('readiness-generation-fence-required');
    const file=path.join(generationRoot,'evidence','readiness.json');
    for(const target of [generationRoot,path.dirname(file),file]) if(fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) fail('readiness-evidence-symlink');
    const body={ format:'whole-core-readiness-v1',binding,sourceDigest,kind:'legacy-rollback',preProof,cutoverProof:legacyProof },bytes=Buffer.from(canonical({ ...body,digest:digest(body) }));
    assertCurrent(); const current=fs.existsSync(file)?fs.readFileSync(file):null;
    if(!current || !current.equals(bytes) && !current.equals(previousEvidence)) fail('readiness-evidence-publication-conflict');
    if(!current.equals(bytes)) publishDurable(file,bytes);
    return openVerifiedLegacyReadiness({ file:path.join(generationRoot,'campaign.sqlite'),binding,sourceDigest,preProof,legacyProof,assertCurrent });
}

export function publishEmptyGenesisReadiness({ generationRoot,binding,sourceDigest,proof,assertCurrent }) {
    if(!path.isAbsolute(generationRoot) || typeof assertCurrent!=='function') fail('readiness-generation-fence-required');
    const file=path.join(generationRoot,'evidence','readiness.json');
    for(const target of [generationRoot,path.dirname(file),file]) if(fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) fail('readiness-evidence-symlink');
    const body={ format:'whole-core-readiness-v1',binding,sourceDigest,kind:'new-empty-genesis',preProof:proof,cutoverProof:proof },bytes=Buffer.from(canonical({ ...body,digest:digest(body) }));
    assertCurrent();
    if(fs.existsSync(file)) { if(!fs.readFileSync(file).equals(bytes)) fail('readiness-evidence-publication-conflict'); }
    else publishDurable(file,bytes);
    return openEmptyGenesisReadiness({ file:path.join(generationRoot,'campaign.sqlite'),binding,proof,assertCurrent });
}

export function publishSchemaUpgradeReadiness({ generationRoot,binding,sourceDigest,evidenceId,preProof,upgradeProof,previousEvidence,assertCurrent }) {
    if(!path.isAbsolute(generationRoot) || !Buffer.isBuffer(previousEvidence) || typeof assertCurrent!=='function') fail('schema-upgrade-fence-required');
    const file=path.join(generationRoot,'evidence','readiness.json');
    for(const member of [generationRoot,path.dirname(file),file]) if(fs.existsSync(member) && fs.lstatSync(member).isSymbolicLink()) fail('readiness-evidence-symlink');
    const body={ format:'whole-core-readiness-v1',binding,sourceDigest,kind:'schema-upgrade',evidenceId,preProof,cutoverProof:upgradeProof },bytes=Buffer.from(canonical({ ...body,digest:digest(body) }));
    assertCurrent(); const current=fs.existsSync(file)?fs.readFileSync(file):null;
    if(!current || !current.equals(bytes) && !current.equals(previousEvidence)) fail('readiness-evidence-publication-conflict');
    if(!current.equals(bytes)) publishDurable(file,bytes);
    return openSchemaUpgradeReadiness({ file:path.join(generationRoot,'campaign.sqlite'),binding,sourceDigest,evidenceId,preProof,upgradeProof,assertCurrent });
}

export function publishCopyReadiness({ generationRoot,binding,sourceDigest,evidenceId,preProof,copyProof,assertCurrent }) {
    assertCurrent();
    const file=path.join(generationRoot,'evidence','readiness.json'),body={ format:'whole-core-readiness-v1',binding,sourceDigest,kind:'campaign-copy',evidenceId,preProof,cutoverProof:copyProof };
    if(fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail('readiness-evidence-symlink');
    const bytes=Buffer.from(canonical({ ...body,digest:digest(body) }));
    if(!fs.existsSync(file) || !fs.readFileSync(file).equals(bytes)) publishDurable(file,bytes);
    return openCopyReadiness({ file:path.join(generationRoot,'campaign.sqlite'),binding,sourceDigest,evidenceId,preProof,copyProof,assertCurrent });
}
