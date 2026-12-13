import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BackupRepository,inspectRecoveryState,inspectRestoredAssetSource } from '../../repositories/live/BackupRepository.js';
import { canonical,digest,hash,fail } from '../../repositories/live/value.js';
import { publishDurable,readStrictJson } from '../../lib/durablePublication.js';
import { verifyRecoveryEvidence } from '../canonicalAdoption/recoveryEvidence.js';
import { inspectCanonicalAssetReferences } from '../../repositories/live/RecoveryAssetRepository.js';
import { assetReferences } from '../../lib/legacyAssetReferences.js';
import { generationAssetLocation } from './generationAssets.js';

function target(root,relative) {
    if (typeof relative!=='string' || relative.includes('\\') || relative.includes(':') || relative.split('/').some(part=>!part || part==='.' || part==='..')) fail('unsafe-live-artifact-path');
    let current=path.resolve(root);
    for (const part of relative.split('/')) { current=path.join(current,part); if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) fail('live-artifact-symlink'); }
    return current;
}
function write(root,relative,bytes) { const file=target(root,relative); fs.mkdirSync(path.dirname(file),{ recursive:true }); const fd=fs.openSync(file,'wx'); try { fs.writeFileSync(fd,bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
function list(root,prefix='') { return fs.readdirSync(root,{ withFileTypes:true }).flatMap(entry=>{ if (entry.isSymbolicLink()) fail('live-artifact-symlink'); const relative=prefix+entry.name; return entry.isDirectory()?list(target(root,entry.name),relative+'/'):[relative]; }).sort(); }
function separate(a,b) {
    const resolve=value=>{ let p=path.resolve(value),suffix=[]; while (!fs.existsSync(p)) { const parent=path.dirname(p); if (parent===p) fail('unresolvable-live-path'); suffix.unshift(path.basename(p)); p=parent; } return path.join(fs.realpathSync(p),...suffix).toLowerCase(); };
    const x=resolve(a),y=resolve(b);
    if (x===y || x.startsWith(y+path.sep) || y.startsWith(x+path.sep)) fail('overlapping-live-artifact-roots');
}
export const assertSeparateRecoveryRoots=(a,b)=>separate(a,b);
export function assertRecoverySourceUnavailable(root) {
    try { if(fs.existsSync(root)) fail('original-live-source-still-available'); }
    catch(error) {
        // The production drill runs in a separate process with no filesystem
        // permission for original paths. Absence and denied access both prove
        // unavailability; ordinary I/O failures do not.
        if(error.code!=='ERR_ACCESS_DENIED' || !process.permission || process.permission.has('fs.read',root)) throw error;
    }
}
export async function backupLiveGeneration({ db,repository:capability,destination,members,fence,assertFence=()=>{} }) {
    if (!path.isAbsolute(destination) || fs.existsSync(destination) || !fence || fence.closed!==true || !Array.isArray(members)) fail('live-backup-fence-required');
    const partial=destination+'.partial';
    if (fs.existsSync(partial)) fail('live-backup-partial-exists');
    fs.mkdirSync(partial,{ recursive:true });
    assertFence();
    const repository=capability ?? new BackupRepository(db),state=repository.state();
    repository.assertReconciled();
    if (fence.campaign!==state.campaign || fence.generation!==state.storage.generation) fail('live-backup-fence-mismatch');
    const paths=new Set();
    for (const member of members) {
        if (!/^(?:legacy\/|legacy-owner\/|evidence\/|objects\/|assets-manifest\.json$|backup-metadata\.json$|campaign\.json$|catalog\.json$)/.test(member.path) || !Buffer.isBuffer(member.bytes) || paths.has(member.path)) fail('invalid-live-backup-member');
        paths.add(member.path); write(partial,member.path,member.bytes);
    }
    await repository.backup(path.join(partial,'campaign.sqlite'));
    assertFence();
    if (!paths.has('campaign.json') || !paths.has('assets-manifest.json') || ![...paths].some(name=>name.startsWith('evidence/'))) fail('incomplete-live-recovery-closure');
    const inventory=list(partial).map(name=>{ const bytes=fs.readFileSync(target(partial,name)); return { path:name,bytes:bytes.length,hash:hash(bytes) }; });
    const body={ format:'phase4-campaign-backup-v1',generation:randomUUID(),state,members:inventory };
    write(partial,'manifest.json',Buffer.from(canonical({ ...body,digest:digest(body) })));
    verifyLiveBackup(partial);
    assertFence();
    fs.renameSync(partial,destination);
    return { backup:destination,artifactDigest:digest(body),state };
}
export function verifyLiveBackup(backup) {
    const manifest=readStrictJson(target(backup,'manifest.json'));
    if (!manifest || manifest.format!=='phase4-campaign-backup-v1') fail('unsupported-live-backup');
    const { digest:expected,...body }=manifest;
    if (digest(body)!==expected || !Array.isArray(body.members)) fail('live-backup-digest-mismatch');
    const paths=new Set(['manifest.json']);
    for (const member of body.members) {
        if (paths.has(member.path)) fail('duplicate-live-backup-member'); paths.add(member.path);
        const bytes=fs.readFileSync(target(backup,member.path));
        if (bytes.length!==member.bytes || hash(bytes)!==member.hash) fail('live-backup-member-mismatch');
    }
    if (canonical(list(backup))!==canonical([...paths].sort()) || !paths.has('campaign.sqlite')) fail('live-backup-unmanifested-member');
    const portable=readStrictJson(target(backup,'campaign.json'));
    if (portable?.campaignId!==manifest.state.campaign || portable.adoptionDigest!==manifest.state.adoptionDigest || portable.generation!==manifest.state.storage.generation) fail('live-backup-portable-mismatch');
    if(paths.has('catalog.json')) {
        const catalog=readStrictJson(target(backup,'catalog.json'));
        if(catalog?.format!=='live-campaign-catalog-member-v1' || ['campaignId','adoptionDigest','generation','incarnation','nonce'].some(key=>catalog.entry?.[key]!==portable[key])) fail('live-backup-catalog-mismatch');
        if(!paths.has('legacy/remainders.json')) fail('missing-live-remainders');
        if(manifest.state.legacyAdapter) for(const suffix of ['.state.json','.drafts.json']) if(!paths.has('legacy-owner/'+catalog.entry.storageKey+suffix)) fail('missing-adopted-legacy-owner-member');
        verifyRecoveryEvidence(target(backup,'evidence'));
    }
    const assets=readStrictJson(target(backup,'assets-manifest.json'));
    if(paths.has('catalog.json') && assets?.format!=='live-assets-v1') fail('invalid-live-assets-manifest');
    if(assets?.format==='live-assets-v1') {
        if(!Array.isArray(assets.assets) || new Set(assets.assets.map(asset=>asset.reference)).size!==assets.assets.length) fail('invalid-live-assets-manifest');
        for(const asset of assets.assets) {
            if(!asset.hash) { if(asset.required || asset.member!==null || asset.bytes!==0) fail('required-live-asset-missing'); continue; }
            if(asset.member!=='objects/'+asset.hash || !paths.has(asset.member)) fail('missing-live-asset-member');
            const bytes=fs.readFileSync(target(backup,asset.member));
            if(hash(bytes)!==asset.hash || bytes.length!==asset.bytes) fail('live-asset-member-mismatch');
        }
        if(paths.has('catalog.json')) {
            const catalog=readStrictJson(target(backup,'catalog.json')),expected=new Set(inspectCanonicalAssetReferences(target(backup,'campaign.sqlite')));
            for(const member of body.members) if(member.path==='legacy/remainders.json' || member.path.startsWith('legacy-owner/')) {
                if(member.path.endsWith('.json')) for(const reference of assetReferences(readStrictJson(target(backup,member.path)))) expected.add(reference);
                else if(member.path.endsWith('.md')) for(const reference of assetReferences(fs.readFileSync(target(backup,member.path),'utf8'),true)) expected.add(reference);
            }
            const parentBackupDigest=inspectRestoredAssetSource(target(backup,'campaign.sqlite'));
            for(const reference of expected) {
                const location=generationAssetLocation({ generationRoot:backup,parentBackupDigest,storageKey:catalog.entry.storageKey,reference }),asset=assets.assets.find(row=>row.reference===reference);
                if(!asset || asset.required!==location.required || location.required && !asset.hash) fail('missing-live-asset-reference-closure');
            }
        }
    }
    if (canonical(inspectRecoveryState(target(backup,'campaign.sqlite')))!==canonical(manifest.state)) fail('live-backup-semantic-mismatch');
    return manifest;
}
export function stageLiveBackupRestore({ backup,restoreRoot,forbiddenRoots=[],resume=false }) {
    if (!path.isAbsolute(restoreRoot) || fs.existsSync(restoreRoot) && (!resume || fs.lstatSync(restoreRoot).isSymbolicLink())) fail('invalid-isolated-restore-root');
    separate(backup,restoreRoot);
    for (const root of forbiddenRoots) separate(root,restoreRoot);
    const manifest=verifyLiveBackup(backup);
    if(!fs.existsSync(restoreRoot)) fs.mkdirSync(restoreRoot);
    const expected=new Set(['manifest.json',...manifest.members.map(member=>member.path)]);
    if(list(restoreRoot).some(member=>!expected.has(member))) fail('unexplained-staged-restore-member');
    for(const relative of expected) {
        const bytes=fs.readFileSync(target(backup,relative)),file=target(restoreRoot,relative);
        if(fs.existsSync(file)) { if(!fs.readFileSync(file).equals(bytes)) fail('staged-restore-member-conflict'); }
        else write(restoreRoot,relative,bytes);
    }
    if(verifyLiveBackup(restoreRoot).digest!==manifest.digest) fail('staged-restore-generation-mismatch');
    return manifest;
}
export function verifyIsolatedLiveRestore({ backup,restoreRoot,unavailableRoots=[],forbiddenRoots=[] }) {
    if(!path.isAbsolute(restoreRoot) || !fs.existsSync(restoreRoot)) fail('invalid-isolated-restore-root');
    separate(backup,restoreRoot);
    for(const root of forbiddenRoots) separate(root,restoreRoot);
    for(const root of unavailableRoots) assertRecoverySourceUnavailable(root);
    const manifest=verifyLiveBackup(backup);
    const restored=verifyLiveBackup(restoreRoot);
    if(restored.digest!==manifest.digest) fail('isolated-restore-artifact-mismatch');
    const proof={ format:'phase4-isolated-restore-v1',status:'verified',artifactDigest:manifest.digest,semanticDigest:restored.state.semanticDigest,campaign:restored.state.campaign,head:restored.state.head.sequence,controlGeneration:restored.state.control[0].control_generation,sourceGeneration:restored.state.storage.generation };
    return { ...proof,digest:digest(proof) };
}
export function isolatedRestoreLiveBackup({ backup,restoreRoot,unavailableRoots=[],forbiddenRoots=[] }) {
    for(const root of unavailableRoots) assertRecoverySourceUnavailable(root);
    stageLiveBackupRestore({ backup,restoreRoot,forbiddenRoots });
    const sealed=verifyIsolatedLiveRestore({ backup,restoreRoot,unavailableRoots,forbiddenRoots });
    publishDurable(path.join(path.dirname(restoreRoot),path.basename(restoreRoot)+'.proof.json'),Buffer.from(canonical(sealed)));
    return sealed;
}
