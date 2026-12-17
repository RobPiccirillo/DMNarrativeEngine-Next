import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import ts from 'typescript';

const migrationFile = file => /^server\/db\//.test(file) && !/^server\/db\/(?:liveCampaignDb\.js$|live-migrations\/)/.test(file) || /^server\/(?:repositories\/migrationStagingRepository(?:\.[cm]?[jt]s)?$|services\/campaignMigration(?:\/|(?:\.[cm]?[jt]s)?$))/.test(file);
const liveFile = file => /^server\/(?:db\/(?:liveCampaignDb\.js$|live-migrations\/)|repositories\/live\/|services\/canonical(?:Adoption|Authority)\/)/.test(file);
const testFile = file => /(?:__tests__|\.test\.)/.test(file);
// These named evaluator fixtures inspect disposable native storage. This is
// intentionally not a directory-wide permission for scripts or gameplay.
const liveInspectionEvaluator = file => ['scripts/phase4/evaluate-authority.mjs','scripts/phase4/portable-lifecycle-scenario.mjs'].includes(file);
const historicalSchemaEvaluator = file => file==='scripts/phase4/schema-upgrade-scenario.mjs';
const liveSql = source => /\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\s+(?:narrator_authority|narrator_profiles|narrator_directions|narrator_scope_state|narrator_turn_bindings|campaigns|campaign_storage|identity_adoptions|adoption_sources|adoption_decisions|commits|canonical_head|turns|turn_revisions|turn_scene_aliases|runtime_aliases|turn_revision_lineage|legacy_history_receipts|legacy_core_layout|accepted_message_links|working_message_links|draft_sets|draft_attempts|draft_revisions|draft_selection|draft_transitions|entities|entity_aliases|entity_control|presence|health_resources|conditions|items|item_ownership|provenance|change_sets|change_set_records|domain_authority|core_transitions|command_outcomes|command_fences|command_aliases|acceptance_preparations|legacy_effect_batches|legacy_effect_steps|dirty_artifacts|fts_sources|canonical_fts|narrative_maintenance|shadow_backlog|shadow_observations|shadow_verifications|shadow_operations|shadow_identity_bindings|shadow_collection_holders|shadow_refreshes|candidate_initial_payload|canonical_genesis|legacy_owner_anchors|legacy_replay_envelopes|generation_readiness|adopted_legacy_control|adopted_legacy_commands|adopted_legacy_file_intents)\b/i.test(source);
export function checkMigrationSource(file, source) {
    const errors = [], migration = migrationFile(file);
    const ast = ts.createSourceFile(file,source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
    function walk(node) {
        if (ts.isStringLiteralLike(node)) {
            const value = node.text;
            const isImport = ts.isImportDeclaration(node.parent) || ts.isExportDeclaration(node.parent)
                || (ts.isCallExpression(node.parent) && (node.parent.expression.kind === ts.SyntaxKind.ImportKeyword || node.parent.expression.getText(ast) === 'require'));
            if (isImport) {
                const target = value.startsWith('.') ? path.posix.normalize(path.posix.join(path.posix.dirname(file),value)) : value;
                const sealedSourceHelper = (file.startsWith('server/services/canonicalAdoption/') || file === 'server/repositories/live/importCanonicalSnapshot.js' || file === 'scripts/phase4/evaluate-authority.mjs') && /^server\/services\/campaignMigration\/(snapshot|readers)\.js$/.test(target);
                if (migrationFile(target) && !migration && !sealedSourceHelper && !testFile(file) && file !== 'scripts/campaign-migration.mjs' && !file.startsWith('scripts/phase2/')) errors.push('forbidden migration import');
                if (value === 'better-sqlite3' && file !== 'server/db/campaignDb.js' && file !== 'server/db/liveCampaignDb.js' && file !== 'server/lib/vectorStore.js' && !historicalSchemaEvaluator(file) && !testFile(file)) errors.push('direct SQLite capability');
                if (target === 'server/db/liveCampaignDb.js' && !file.startsWith('server/repositories/live/') && !liveInspectionEvaluator(file) && !testFile(file)) errors.push('direct live SQLite capability');
                if(target==='server/services/canonicalAuthority/reconcileEffects.js' && file!=='server/services/canonicalAuthority/router.js' && !testFile(file)) errors.push('residual publication outside authority router');
                if (liveFile(file) && /(?:vectorStore|vectorService|embedder|vault|llm|provider|modLoader|bundled-mods|services\/mods\/|authorityControlStore|campaignHydrator|routes\/)/i.test(value)) errors.push('forbidden live repository dependency');
                if (migration && /(?:vectorStore|embedder|vault|llm|provider|modLoader|authorityControlStore|campaignHydrator|legacyAdoption|fileStore|routes\/)/i.test(value)) errors.push('forbidden live/provider capability');
            }
            if (migration && /\b(?:CREATE|ALTER|DROP)\s+(?:TABLE|INDEX|TRIGGER)\b/i.test(value)
                && !file.startsWith('server/db/migrations/') && !(file === 'server/db/campaignDb.js' && value.startsWith('CREATE TABLE IF NOT EXISTS schema_migrations ('))) errors.push('DDL outside migrations');
        }
        if (!testFile(file) && !migration && file!=='server/db/liveCampaignDb.js' && !liveInspectionEvaluator(file) && !historicalSchemaEvaluator(file) && !file.startsWith('server/db/live-migrations/') && !file.startsWith('server/repositories/live/') && file!=='server/lib/vectorStore.js' && ts.isCallExpression(node)
            && /\.(?:prepare|exec)$/.test(node.expression.getText(ast)) && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]) && /^\s*(?:SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|REPLACE)\b/i.test(node.arguments[0].text) && liveSql(node.arguments[0].text)) errors.push('SQL outside repository capability');
        if (migration && ts.isCallExpression(node) && /(?:loadExtension|\.applyAuthority|\.saveCampaign|\.hydrateCampaign|\.restoreCampaign)$/.test(node.expression.getText(ast))) errors.push('forbidden live mutation');
        ts.forEachChild(node,walk);
    }
    walk(ast);
    return [...new Set(errors)].map(e=>file+': '+e);
}
export function migrationGate(root) {
    const files = execFileSync('git',['ls-files','--cached','--others','--exclude-standard'],{cwd:root,encoding:'utf8'}).trim().split(/\r?\n/);
    return [...new Set(files)].filter(f=>/\.[cm]?[jt]sx?$/.test(f) && !testFile(f)).flatMap(f=>checkMigrationSource(f,fs.readFileSync(path.join(root,f),'utf8')));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const errors=migrationGate(fileURLToPath(new URL('../../',import.meta.url)));
    errors.forEach(e=>console.error(e)); console.log('Phase 2 migration boundary: '+(errors.length ? 'FAIL' : 'PASS')); process.exitCode=errors.length ? 1 : 0;
}
