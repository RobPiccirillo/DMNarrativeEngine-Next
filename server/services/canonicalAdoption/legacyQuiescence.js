import fs from 'node:fs';
import path from 'node:path';
import { validateLifecycleSources } from '../lifecycleValidation.js';
import { parseStrictJson } from '../../lib/durablePublication.js';
import { fail } from '../../repositories/live/value.js';

export function assertLegacySourceQuiescent(directory,id) {
    if(typeof id!=='string' || !/^[a-zA-Z0-9_-]+$/.test(id)) fail('invalid-storage-key');
    const bytes=suffix=>{
        const file=path.join(directory,id+suffix);
        if(fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail('legacy-quiescence-source-symlink');
        return fs.existsSync(file)?fs.readFileSync(file):null;
    };
    const result=validateLifecycleSources(bytes);
    if(!result.valid || result.unresolved) fail('explicit-legacy-draft-resolution-required');
    const stateBytes=bytes('.state.json'),state=stateBytes?parseStrictJson(stateBytes):null;
    if(!state || !Array.isArray(state.messages)) fail('legacy-state-required');
    if(state.messages.some(message=>message.pendingCommit || message.commitFailed || message.swipeSet)) fail('explicit-legacy-draft-resolution-required');
    return result;
}
