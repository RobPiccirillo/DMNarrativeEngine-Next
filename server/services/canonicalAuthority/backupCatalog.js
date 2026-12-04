import fs from 'node:fs';
import path from 'node:path';
import { publishDurable,readStrictJson } from '../../lib/durablePublication.js';
import { canonical,digest,hash,fail } from '../../repositories/live/value.js';
import { verifyLiveBackup } from './backup.js';

const artifactPattern=/^(\d+)-[a-f0-9-]{36}$/;
/** Labels and tombstones live outside immutable native recovery artifacts. */
export function createLiveBackupCatalog({ dataRoot }) {
    const root=path.resolve(dataRoot);
    function inside(...parts) {
        let current=root;
        if(fs.existsSync(root) && fs.lstatSync(root).isSymbolicLink()) fail('backup-catalog-symlink');
        for(const part of parts) {
            if(typeof part!=='string' || !part || part==='.' || part==='..' || /[\\/:]/.test(part)) fail('unsafe-backup-catalog-path');
            current=path.join(current,part);
            if(fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) fail('backup-catalog-symlink');
        }
        return current;
    }
    const base=binding=>inside('backups','canonical',binding.incarnation);
    function receipt(binding,key) {
        const file=inside('backups','canonical',binding.incarnation,'.catalog',key+'.json'),value=readStrictJson(file);
        if(!value) return null;
        const { digest:checksum,...body }=value;
        if(body.format!=='canonical-backup-entry-v1' || body.artifactKey!==key || body.campaignId!==binding.campaignId || body.incarnation!==binding.incarnation || digest(body)!==checksum || !Number.isSafeInteger(body.revision) || body.revision<1 || typeof body.deleted!=='boolean' || typeof body.label!=='string') fail('invalid-backup-catalog-entry');
        return body;
    }
    function identity(binding,key) {
        if(!artifactPattern.test(key)) fail('invalid-backup-artifact-key');
        const directory=inside('backups','canonical',binding.incarnation,key),manifest=readStrictJson(inside('backups','canonical',binding.incarnation,key,'manifest.json'));
        if(!manifest) fail('live-backup-not-found');
        const { digest:checksum,...body }=manifest;
        if(body.format!=='phase4-campaign-backup-v1' || digest(body)!==checksum || body.state?.campaign!==binding.campaignId || body.state?.adoptionDigest!==binding.adoptionDigest || body.state?.storage?.incarnation!==binding.incarnation || !Array.isArray(body.members)) fail('backup-catalog-binding-conflict');
        const file=inside('backups','canonical',binding.incarnation,key,'backup-metadata.json'),bytes=fs.readFileSync(file),member=body.members.find(row=>row.path==='backup-metadata.json');
        if(!member || member.hash!==hash(bytes) || member.bytes!==bytes.length) fail('backup-metadata-integrity-conflict');
        const meta=JSON.parse(bytes.toString('utf8'));
        if(meta.format!=='canonical-manual-backup-v1' || meta.campaignId!==binding.campaignId || meta.incarnation!==binding.incarnation || String(meta.timestamp)!==key.split('-')[0]) fail('backup-metadata-binding-conflict');
        return { directory,manifest,meta };
    }
    function entry(binding,key) {
        const recorded=receipt(binding,key); if(recorded?.deleted) return null;
        const { manifest,meta }=identity(binding,key);
        if(recorded && recorded.artifactDigest!==manifest.digest) fail('backup-catalog-artifact-conflict');
        return { ...meta,label:recorded?.label ?? meta.label,artifactKey:key,artifactDigest:manifest.digest,format:'phase4-campaign-backup-v1' };
    }
    function list(binding) {
        const directory=base(binding); if(!fs.existsSync(directory)) return [];
        return fs.readdirSync(directory).filter(key=>artifactPattern.test(key)).map(key=>entry(binding,key)).filter(Boolean).sort((a,b)=>b.timestamp-a.timestamp);
    }
    function select(binding,timestamp,{ includeDeleted=false }={}) {
        if(!/^\d+$/.test(String(timestamp))) fail('invalid-backup-timestamp');
        const directory=base(binding),keys=new Set(fs.existsSync(directory)?fs.readdirSync(directory).filter(key=>artifactPattern.test(key) && key.split('-')[0]===String(timestamp)):[]);
        const records=inside('backups','canonical',binding.incarnation,'.catalog');
        if(includeDeleted && fs.existsSync(records)) for(const file of fs.readdirSync(records)) { const key=file.replace(/\.json$/,''); if(artifactPattern.test(key) && key.split('-')[0]===String(timestamp)) keys.add(key); }
        if(keys.size!==1) fail(keys.size?'ambiguous-backup-timestamp':'live-backup-not-found');
        const key=[...keys][0]; if(!includeDeleted && receipt(binding,key)?.deleted) fail('live-backup-deleted');
        return key;
    }
    function save(binding,body,assertCurrent) {
        const directory=inside('backups','canonical',binding.incarnation,'.catalog'); assertCurrent(); fs.mkdirSync(directory,{ recursive:true });
        assertCurrent(); publishDurable(path.join(directory,body.artifactKey+'.json'),Buffer.from(canonical({ ...body,digest:digest(body) })));
    }
    function label(binding,timestamp,value,assertCurrent) {
        if(typeof value!=='string' || value.length>4000) fail('invalid-live-backup-label');
        const key=select(binding,timestamp),meta=entry(binding,key),old=receipt(binding,key);
        if(meta.label===value) { assertCurrent(); return meta; }
        save(binding,{ format:'canonical-backup-entry-v1',campaignId:binding.campaignId,incarnation:binding.incarnation,artifactKey:key,artifactDigest:meta.artifactDigest,label:value,deleted:false,revision:(old?.revision ?? 0)+1 },assertCurrent);
        return { ...meta,label:value };
    }
    function remove(binding,timestamp,assertCurrent) {
        const key=select(binding,timestamp,{ includeDeleted:true }),old=receipt(binding,key);
        if(!old?.deleted) {
            const meta=entry(binding,key);
            save(binding,{ format:'canonical-backup-entry-v1',campaignId:binding.campaignId,incarnation:binding.incarnation,artifactKey:key,artifactDigest:meta.artifactDigest,label:meta.label,deleted:true,revision:(old?.revision ?? 0)+1 },assertCurrent);
        }
        // A durable tombstone hides the artifact before the move. Repeating a
        // lost response completes quarantine without destroying recovery bytes.
        const source=inside('backups','canonical',binding.incarnation,key),quarantine=inside('backups','canonical',binding.incarnation,'.quarantine'),destination=inside('backups','canonical',binding.incarnation,'.quarantine',key);
        assertCurrent(); fs.mkdirSync(quarantine,{ recursive:true });
        if(fs.existsSync(source)) { if(fs.existsSync(destination)) fail('backup-quarantine-conflict'); assertCurrent(); fs.renameSync(source,destination); }
        else if(!fs.existsSync(destination)) fail('backup-quarantine-recovery-required');
        return { ok:true,quarantined:true };
    }
    function detail(binding,timestamp) {
        const key=select(binding,timestamp),meta=entry(binding,key),{ directory }=identity(binding,key),manifest=verifyLiveBackup(directory);
        return { meta,files:manifest.members.map(member=>member.path),artifactDigest:manifest.digest };
    }
    function restoreSource(binding,timestamp) {
        const key=select(binding,timestamp),meta=entry(binding,key),{ directory }=identity(binding,key);
        return { directory,meta,manifest:verifyLiveBackup(directory) };
    }
    return Object.freeze({ list,detail,label,remove,restoreSource });
}
