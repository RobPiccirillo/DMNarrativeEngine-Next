import { it,expect } from 'vitest';
import { checkMigrationSource } from '../../../scripts/architecture/check-migration.mjs';
import fs from 'node:fs';

it('retires adopted destructive archive writes at service and repository boundaries',()=>{
    const source=fs.readFileSync('server/repositories/live/HostArchiveRepository.js','utf8').replaceAll('\r\n','\n');
    expect(source.match(/ {4}remove\([^]*?\n {4}}/)?.[0]).toBe("    remove() {\n        fail('canonical-history-deletion-retired');\n    }");
    const router=fs.readFileSync('server/services/canonicalAuthority/router.js','utf8');
    const remove=router.slice(router.indexOf('    function removeArchive('),router.indexOf('    function renameArchive('));
    expect(remove).toContain("if(selected.adopted) fail('canonical-history-deletion-retired')");
    expect(remove).not.toMatch(/writeSnapshot|replayArchiveRemoval|repository\.removeArchive|reconcileEffects/);
});

it('keeps staging and raw SQLite handles out of gameplay while allowing the dedicated live opener',()=>{
    expect(checkMigrationSource('src/services/game.ts',"import { openCampaignDb } from '../../server/db/campaignDb.js';")).toContain('src/services/game.ts: forbidden migration import');
    expect(checkMigrationSource('server/routes/game.js',"import { openLiveCampaignDb } from '../db/liveCampaignDb.js';")).toContain('server/routes/game.js: direct live SQLite capability');
    expect(checkMigrationSource('server/services/game.js',"db.prepare('UPDATE entities SET name=?').run(value);")).toContain('server/services/game.js: SQL outside repository capability');
    expect(checkMigrationSource('server/db/liveCampaignDb.js',"import Database from 'better-sqlite3';")).toEqual([]);
    expect(checkMigrationSource('server/repositories/live/GameRepository.js',"import { openLiveCampaignDb } from '../../db/liveCampaignDb.js';")).toEqual([]);
    expect(checkMigrationSource('server/repositories/live/GameRepository.js',"import { embed } from '../../lib/embedder.js';")).toContain('server/repositories/live/GameRepository.js: forbidden live repository dependency');
    for(const dependency of ['../../services/vectorService.js','../../services/mods/native/runtime.js','../../../public/bundled-mods/worldmap/runtime.js']) expect(checkMigrationSource('server/repositories/live/GameRepository.js',`import { load } from '${dependency}';`)).toContain('server/repositories/live/GameRepository.js: forbidden live repository dependency');
});
it('keeps required residual publication behind the central authority router',()=>{
    const source="import { reconcileCanonicalEffects } from './canonicalAuthority/reconcileEffects.js';";
    expect(checkMigrationSource('server/services/bypass.js',source)).toContain('server/services/bypass.js: residual publication outside authority router');
    expect(checkMigrationSource('server/services/canonicalAuthority/router.js',"import { reconcileCanonicalEffects } from './reconcileEffects.js';")).toEqual([]);
});
for(const table of ['runtime_aliases','turn_scene_aliases','turn_revisions','domain_authority','command_outcomes','shadow_verifications','shadow_operations','shadow_identity_bindings','shadow_collection_holders','shadow_refreshes','candidate_initial_payload','canonical_genesis','legacy_owner_anchors','legacy_replay_envelopes','generation_readiness','adopted_legacy_control','adopted_legacy_commands','adopted_legacy_file_intents']) it(`rejects direct reads and writes of ${table} outside repositories`,()=>{
    expect(checkMigrationSource('server/routes/bypass.js',`db.prepare('SELECT * FROM ${table}').all();`)).toContain('server/routes/bypass.js: SQL outside repository capability');
    expect(checkMigrationSource('server/services/bypass.js',`db.prepare('DELETE FROM ${table}').run();`)).toContain('server/services/bypass.js: SQL outside repository capability');
});
