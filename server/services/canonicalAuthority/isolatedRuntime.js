import fs from 'node:fs';
import path from 'node:path';
import { verifyLiveBackup,assertSeparateRecoveryRoots,assertRecoverySourceUnavailable } from './backup.js';
import { createStorageCatalog } from '../canonicalAdoption/storageCatalog.js';
import { readStrictJson,publishDurable } from '../../lib/durablePublication.js';
import { generationAssetLocation } from './generationAssets.js';
import { inspectRestoredAssetSource } from '../../repositories/live/BackupRepository.js';
import { canonical,fail } from '../../repositories/live/value.js';

function member(root,relative) {
    if(typeof relative!=='string' || relative.includes('\\') || relative.includes(':') || relative.split('/').some(part=>!part || part==='.' || part==='..')) fail('unsafe-isolated-runtime-member');
    const file=path.join(root,...relative.split('/')); fs.mkdirSync(path.dirname(file),{ recursive:true }); return file;
}
/** Disposable live layout for an isolated proof; this is not a restore-over-current operation. */
export function stageIsolatedBackupRuntime({ backup,dataRoot,unavailableRoots,forbiddenRoots }) {
    if(!path.isAbsolute(dataRoot) || fs.existsSync(dataRoot) || !Array.isArray(unavailableRoots) || !unavailableRoots.length || !Array.isArray(forbiddenRoots) || !forbiddenRoots.length) fail('isolated-runtime-roots-required');
    for(const root of unavailableRoots) assertRecoverySourceUnavailable(root);
    return stageDetachedBackupRuntime({ backup,dataRoot,forbiddenRoots });
}

/** Staging alone is not a source-unavailable proof. The restricted verifier
 * establishes isolation before it opens this complete detached layout. */
export function stageDetachedBackupRuntime({ backup,dataRoot,forbiddenRoots }) {
    if(!path.isAbsolute(dataRoot) || fs.existsSync(dataRoot) || !Array.isArray(forbiddenRoots) || !forbiddenRoots.length) fail('isolated-runtime-roots-required');
    assertSeparateRecoveryRoots(backup,dataRoot);
    for(const root of forbiddenRoots) assertSeparateRecoveryRoots(root,dataRoot);
    const manifest=verifyLiveBackup(backup),catalogMember=readStrictJson(path.join(backup,'catalog.json')),portable=readStrictJson(path.join(backup,'campaign.json')),entry=catalogMember?.entry;
    if(catalogMember?.format!=='live-campaign-catalog-member-v1' || !entry || !['storageKey','rootKey','generation'].every(key=>typeof entry[key]==='string' && /^[a-zA-Z0-9_-]{1,100}$/.test(entry[key]))) fail('isolated-runtime-catalog-required');
    fs.mkdirSync(dataRoot,{ recursive:true });
    const catalog=createStorageCatalog(dataRoot); catalog.replace(0,()=>[{ ...entry,phase:'adopting' }],{ retainedTombstones:catalogMember.tombstones ?? [] });
    const root=path.join(dataRoot,'live-campaigns',entry.rootKey),generation=path.join(root,'generations',entry.generation); fs.mkdirSync(generation,{ recursive:true });
    for(const row of manifest.members) if(!['catalog.json','campaign.json'].includes(row.path)) fs.copyFileSync(path.join(backup,...row.path.split('/')),member(generation,row.path));
    publishDurable(path.join(root,'campaign.json'),Buffer.from(canonical(portable)));
    const assetRoots={ portraits:path.join(dataRoot,'recovery-portraits') },assets=readStrictJson(path.join(backup,'assets-manifest.json'));
    const parentBackupDigest=inspectRestoredAssetSource(path.join(generation,'campaign.sqlite'));
    for(const asset of assets?.format==='live-assets-v1'?assets.assets:[]) if(asset.member) {
        const location=generationAssetLocation({ generationRoot:generation,parentBackupDigest,storageKey:entry.storageKey,reference:asset.reference }),destination=member(location.group==='portraits'?assetRoots.portraits:dataRoot,location.relative);
        fs.copyFileSync(path.join(backup,...asset.member.split('/')),destination);
    }
    fs.mkdirSync(path.join(dataRoot,'campaigns'),{ recursive:true });
    // The only runnable locator is published after the complete generation exists.
    catalog.replace(catalog.read().version,entries=>entries.map(value=>({ ...value,phase:'ready' })));
    return { format:'isolated-live-runtime-v1',dataRoot,storageKey:entry.storageKey,campaignId:entry.campaignId,artifactDigest:manifest.digest,assetRoots };
}
