import path from 'node:path';
import fs from 'node:fs';
import { liveTransaction } from '../../db/liveCampaignDb.js';
import { byteVersion,readExact,parseStrictJson,publishDurable } from '../../lib/durablePublication.js';
import { assertSafeCanonicalInput } from '../../services/canonicalAdoption/source.js';
import { AdoptedLegacyJournalRepository } from './AdoptedLegacyJournalRepository.js';
import { CampaignRepository } from './CampaignRepository.js';
import { canonical,hash,fail } from './value.js';

/** File publication occurs between SQL decisions, with currentness rechecked at each sink. */
export class AdoptedLegacyFileRepository {
    constructor(db,campaign,{ directory,storageId,guardWrite=()=>{},boundary=()=>{} }) {
        if(!path.isAbsolute(directory) || !/^[a-zA-Z0-9_-]+$/.test(storageId)) fail('invalid-adopted-legacy-location');
        Object.assign(this,{ db,campaign,directory,storageId,guardWrite,boundary });
        this.journal=new AdoptedLegacyJournalRepository(db,campaign,{ guardWrite });
    }
    file(target) {
        if(!/^\.(?:drafts|state|npcs|locations|mod-[a-zA-Z0-9_.-]+|lore|entities|facts|timeline|divergence|overworld|archive\.(?:chapters|index)|relationship-memory\.(?:npc-to-mc|npc-to-npc))\.json$/.test(target) && target!=='.json') fail('invalid-legacy-file-target');
        const file=path.join(this.directory,this.storageId+target);
        if(!fs.existsSync(this.directory) || fs.lstatSync(this.directory).isSymbolicLink() || fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail('adopted-legacy-symlink-refused');
        return file;
    }
    publish({ target,domain,format,key,semantic,result,after,expectedVersion,assertCurrent=()=>{} }) {
        const file=this.file(target); assertSafeCanonicalInput(parseStrictJson(after)); assertSafeCanonicalInput(JSON.parse(semantic));
        liveTransaction(this.db,()=>{
            const owner=this.journal.assertWritable(); this.journal.control(); this.guardWrite();
            assertCurrent();
            if(this.db.prepare("SELECT 1 FROM adopted_legacy_file_intents WHERE campaign=? AND status='pending'").get(this.campaign)) fail('legacy-file-recovery-required');
            if(byteVersion(readExact(file))!==expectedVersion) fail('legacy-file-version-conflict');
            const allocator=new CampaignRepository(this.db),binding=allocator.binding(),commandId=allocator.allocate('command',this.campaign);
            this.db.prepare("INSERT INTO adopted_legacy_file_intents VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending')").run(this.campaign,key,commandId,target,domain,format,semantic,hash(semantic),expectedVersion,byteVersion(after),after.toString('base64'),canonical(result),owner.epoch,binding.generation,binding.nonce);
        });
        this.boundary('intent-committed'); this.recover();
    }
    recover() {
        const rows=this.db.prepare("SELECT * FROM adopted_legacy_file_intents WHERE campaign=? AND status='pending' ORDER BY rowid").all(this.campaign);
        if(rows.length>1) fail('legacy-file-intent-conflict');
        for(const row of rows) {
            const file=this.file(row.target),owner=this.journal.assertWritable(); this.guardWrite();
            const assertBinding=()=>{
                const binding=new CampaignRepository(this.db).binding();
                if(row.epoch!==this.journal.owner().epoch || row.storage_generation!==binding.generation || row.storage_nonce!==binding.nonce) fail('stale-legacy-file-intent');
            };
            assertBinding();
            if(row.epoch!==owner.epoch || hash(row.semantic)!==row.semantic_digest) fail('stale-legacy-file-intent');
            const after=Buffer.from(row.after_bytes,'base64');
            if(byteVersion(after)!==row.after_version) fail('legacy-file-intent-integrity-conflict');
            assertSafeCanonicalInput(parseStrictJson(after));
            const current=byteVersion(readExact(file));
            if(current!==row.source_version && current!==row.after_version) fail('legacy-file-recovery-conflict');
            if(current!==row.after_version) publishDurable(file,after,event=>{
                this.boundary(event); this.guardWrite();
                assertBinding();
                if(event==='temporary-synced' && byteVersion(readExact(file))!==row.source_version) fail('legacy-file-recovery-conflict');
            });
            this.boundary('file-published');
            liveTransaction(this.db,()=>{
                this.guardWrite();
                assertBinding();
                if(this.journal.owner().epoch!==row.epoch || byteVersion(readExact(file))!==row.after_version) fail('legacy-file-recovery-conflict');
                this.db.prepare('INSERT INTO command_outcomes VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(this.campaign,row.domain,'caller-key',row.operation_key,row.command_id,row.semantic_format,row.semantic,row.semantic_digest,row.result,row.after_version,'legacy-runtime',row.epoch,'current');
                this.db.prepare('INSERT INTO command_aliases VALUES (?,?,?,?,?)').run(this.campaign,row.operation_key,row.domain,'caller-key',row.operation_key);
                this.db.prepare("UPDATE adopted_legacy_file_intents SET status='completed' WHERE campaign=? AND operation_key=? AND status='pending'").run(this.campaign,row.operation_key);
                this.db.prepare('UPDATE adopted_legacy_control SET version=version+1,file_version=file_version+1 WHERE campaign=?').run(this.campaign);
            });
            this.boundary('outcome-committed');
        }
        return rows.length;
    }
}
