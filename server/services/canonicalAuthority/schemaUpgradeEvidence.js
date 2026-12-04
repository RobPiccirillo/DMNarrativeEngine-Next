import fs from 'node:fs';
import path from 'node:path';
import { readStrictJson } from '../../lib/durablePublication.js';
import { verifySchemaUpgradeEvidenceSource } from '../../repositories/live/SchemaUpgradeRepository.js';
import { digest,fail } from '../../repositories/live/value.js';

export function verifySchemaUpgradeSources(generationRoot) {
    const root=path.join(generationRoot,'evidence','schema-upgrade');
    if(!fs.existsSync(root)) return [];
    if(fs.lstatSync(root).isSymbolicLink()) fail('schema-upgrade-evidence-symlink');
    return fs.readdirSync(root).sort().map(name=>{
        if(!/^[a-f0-9-]{36}$/.test(name)) fail('invalid-schema-upgrade-evidence');
        const directory=path.join(root,name),file=path.join(directory,'source.sqlite'),metadata=path.join(directory,'inventory.json');
        for(const member of [directory,file,metadata]) if(fs.lstatSync(member).isSymbolicLink()) fail('schema-upgrade-evidence-symlink');
        const record=readStrictJson(metadata),{ digest:checksum,...body }=record ?? {};
        if(body.format!=='schema-upgrade-source-evidence-v1' || body.requestId!==name || digest(body)!==checksum) fail('invalid-schema-upgrade-evidence');
        return verifySchemaUpgradeEvidenceSource({ file,binding:record.inventory.binding,expectedInventory:record.inventory,upgradedFile:path.join(generationRoot,'campaign.sqlite') });
    });
}
