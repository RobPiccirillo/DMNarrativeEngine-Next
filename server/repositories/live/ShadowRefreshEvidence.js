import { canonical,digest,hash } from './value.js';

/** Re-read every retained byte witness independently of the refresh planner. */
export function readShadowRefreshEvidence(db,campaign,add) {
    return db.prepare('SELECT r.*,o.fingerprint FROM shadow_refreshes r JOIN shadow_observations o ON o.campaign=r.campaign AND o.ordinal=r.observation WHERE r.campaign=? ORDER BY r.commit_sequence').all(campaign).map(row=>{
        let record,documents;
        try {
            record=JSON.parse(row.record); documents=new Map();
            if(record.format!=='sealed-shadow-refresh-v1' || digest(record)!==row.record_digest || digest([record.manifest.sources,record.manifest.objects])!==row.source_digest || row.source_digest!==row.fingerprint || row.refresh_key!=='sealed-refresh:'+row.record_digest) throw Error('refresh-binding');
            for(const source of record.manifest.sources.filter(value=>value.presence==='present')) {
                const encoded=record.raw[source.family],bytes=Buffer.from(encoded,'base64');
                if(bytes.toString('base64')!==encoded || hash(bytes)!==source.hash || bytes.length!==source.bytes || !Buffer.from(bytes.toString('utf8')).equals(bytes)) throw Error('refresh-bytes');
                if(source.path.endsWith('.json')) documents.set(source.family,JSON.parse(bytes));
            }
            if(canonical(Object.keys(record.raw).sort())!==canonical(record.manifest.sources.filter(value=>value.presence==='present').map(value=>value.family).sort())) throw Error('refresh-coverage');
        } catch { add('shadow-refresh-evidence-mismatch',row.refresh_key); documents=null; }
        return { ...row,documents,kind:'refresh',operation_key:row.refresh_key,projected_commit:row.commit_sequence };
    });
}
