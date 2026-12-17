import { createNarratorDirectionRoutes } from './server/routes/narratorDirection.js';
import { createAcceptanceRouter } from './server/routes/acceptance.js';
import { createAuthorityRouter } from './server/services/canonicalAuthority/router.js';
import { createCanonicalAuthorityRoutes,rejectRetiredLegacyRoutes } from './server/routes/canonicalAuthority.js';
import { registerCoreAuthority,registerCampaignFreeze,legacyRemainderRequestScope } from './server/lib/coreAuthorityBoundary.js';
import { createCampaignFreeze } from './server/services/canonicalAuthority/campaignFreeze.js';
import { createCampaignFreezeRoutes,campaignFreezeRequestScope } from './server/routes/campaignFreeze.js';
import { captureLegacyShadowOperations } from './server/routes/canonicalShadow.js';
import { createShadowLifecycle } from './server/services/canonicalAuthority/shadowLifecycle.js';
import { createShadowLifecycleRoutes } from './server/routes/canonicalShadowLifecycle.js';
import { createGenerationRestore } from './server/services/canonicalAuthority/generationRestore.js';
import { createCanonicalRestoreRoutes } from './server/routes/canonicalRestore.js';
import { createGenerationRollback } from './server/services/canonicalAuthority/generationRollback.js';
import { createCanonicalRollbackRoutes } from './server/routes/canonicalRollback.js';
import { createEmptyCampaignLifecycle } from './server/services/canonicalAuthority/emptyCampaign.js';
import { createCanonicalEmptyCampaignRoutes } from './server/routes/canonicalEmptyCampaign.js';
import { createGenerationDelete } from './server/services/canonicalAuthority/generationDelete.js';
import { createCanonicalDeleteRoutes } from './server/routes/canonicalDelete.js';
import { createRecoveryStatus } from './server/services/canonicalAuthority/recoveryStatus.js';
import { createCanonicalRecoveryRoutes } from './server/routes/canonicalRecovery.js';
import { createSchemaUpgradeLifecycle } from './server/services/canonicalAuthority/schemaUpgrade.js';
import { createCanonicalSchemaUpgradeRoutes } from './server/routes/canonicalSchemaUpgrade.js';
import { createContinuationImport } from './server/services/canonicalAuthority/continuationImport.js';
import { createCanonicalContinuationRoutes } from './server/routes/canonicalContinuation.js';
import { createCanonicalPortableRoutes } from './server/routes/canonicalPortable.js';
import { acceptanceWriteGuard } from './server/lib/acceptanceWriteGuard.js';
import express from 'express';
import cors from 'cors';
import { KeyVault } from './server/vault.js';
import { DATA_DIR, CAMPAIGNS_DIR, PUBLIC_ASSETS_DIR, MODS_DIR, BUNDLED_MODS_DIR, APP_VERSION, ensureDirs } from './server/lib/fileStore.js';
import { createVaultRouter } from './server/routes/vault.js';
import { createSettingsRouter } from './server/routes/settings.js';
import { createCampaignsRouter } from './server/routes/campaigns.js';
import { createLifecycleRouter } from './server/routes/lifecycle.js';
import { createArchiveRouter } from './server/routes/archive.js';
import { createChaptersRouter } from './server/routes/chapters.js';
import { createTimelineRouter } from './server/routes/timeline.js';
import { createFactsRouter } from './server/routes/facts.js';
import { createBackupsRouter } from './server/routes/backups.js';
import { createAssetsRouter } from './server/routes/assets.js';
import { createOverworldRouter } from './server/routes/overworld.js';
import { createTransferRouter } from './server/routes/transfer.js';
import { createDivergenceRouter } from './server/routes/divergence.js';
import { createRulesRouter } from './server/routes/rules.js';
import { createLLMProxyRouter } from './server/routes/llmProxy.js';
import { createEmbeddingRouter } from './server/routes/embedding.js';
import { createTtsRouter } from './server/routes/tts.js';
import { createSceneImagesRouter } from './server/routes/sceneImages.js';
import { createModsRouter } from './server/routes/mods.js';
import { createCampaignAssetsRouter } from './server/routes/campaignAssets.js';
import { loadMods } from './server/lib/modLoader.js';
import { registerModTables } from './server/lib/modTableRegistry.js';
import { mountGenericTableRoutes, mountModTableRoutes, serverTableRegistry } from './server/lib/tableRegistry.js';
import { registerLocationTable } from './server/lib/locationTable.js';
import { initDb, markVectorStoreUnavailable } from './server/lib/vectorStore.js';
import { warmup as warmupEmbedder } from './server/lib/embedder.js';
import { warmupTts } from './server/lib/tts.js';
import { serverError } from './server/lib/serverError.js';
import { createHostGuard, createFetchSiteGuard } from './server/lib/requestGuards.js';
import { acquireLease } from './server/lib/dataDirectoryLease.js';

// Cooperating offline migration exclusion only; no campaign DB discovery/open.
const dataLease = acquireLease(DATA_DIR, 'application-server');
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(0));

const app = express();
const campaignFreeze=createCampaignFreeze({ dataRoot:DATA_DIR });
const coreAuthority=createAuthorityRouter({ dataRoot:DATA_DIR,guardWrite:id=>campaignFreeze.assertWrite(id),recoveryFence:(id,token)=>campaignFreeze.assertFrozen(id,token),admissionFence:id=>campaignFreeze.openFence(id),sourceOptions:{ descriptorRoots:[BUNDLED_MODS_DIR,MODS_DIR],assetRoots:{ portraits:PUBLIC_ASSETS_DIR } },remainderFamilies:()=>serverTableRegistry.list().map(table=>table.fileSuffix.replace(/^\./,'').replace(/\.json$/,'')) });
registerCoreAuthority(CAMPAIGNS_DIR,coreAuthority);
registerCampaignFreeze(CAMPAIGNS_DIR,campaignFreeze);
process.once('exit',()=>{ coreAuthority.shutdown(); dataLease.release(); });
const PORT = 3001;

// Initialize vault
const vault = new KeyVault(DATA_DIR);
ensureDirs();

// Auto-initialize vault with machine key if it doesn't exist
if (!vault.exists()) {
    vault.create({ presets: [] }, null);
    console.log('[Vault] Auto-created with machine key');
}
// Auto-unlock machine-key vaults on startup
if (!vault.isUnlocked()) {
    try {
        vault.unlock(null);
        console.log('[Vault] Auto-unlocked with machine key');
    } catch (e) {
        // Password-protected vault — frontend will prompt for password
        console.log('[Vault] Password-protected vault, manual unlock required');
    }
}

// ─── Middleware ───
// The API has no authentication, so "who can reach it" is the whole access
// control. Three layers, each closing a door the others do not:
//
//   1. Host guard — DNS rebinding. A page on attacker.example whose DNS flips
//      to 127.0.0.1 is same-origin with this server as far as the browser is
//      concerned; only the Host header still names the attacker. Answer only
//      requests addressed to loopback, the bound address, or $ALLOWED_HOSTS.
//   2. CORS allowlist — which origins may READ responses cross-origin.
//   3. Fetch-site guard (below, /api only) — cross-site requests that CORS
//      does not stop: an auto-submitted form (the request lands, only the
//      reply is hidden) or a sandboxed <iframe>, whose origin is "null".
//
// Allowed origins:
//   - Vite dev URL → local development via http://localhost:5173
//   - 'null', ONLY under Electron: its production build loads the frontend via
//     file://, which the browser reports as origin "null". Outside Electron
//     that same "null" is what a sandboxed <iframe> on any website sends, and
//     allowlisting it unconditionally let every web page read /api/vault/keys.
//   - $ALLOWED_ORIGINS (comma-separated) for operators hosting the frontend
//     elsewhere.
const BIND_HOST = process.env.HOST || '127.0.0.1';
const ALLOWED_ORIGINS = new Set(['http://localhost:5173']);
if (process.versions.electron) ALLOWED_ORIGINS.add('null');
if (process.env.ALLOWED_ORIGINS) {
    process.env.ALLOWED_ORIGINS.split(',').forEach(o => ALLOWED_ORIGINS.add(o.trim()));
}
const ALLOWED_HOSTS = process.env.ALLOWED_HOSTS
    ? process.env.ALLOWED_HOSTS.split(',').map(h => h.trim()).filter(Boolean)
    : [];
app.use(createHostGuard({ bindHost: BIND_HOST, allowedHosts: ALLOWED_HOSTS }));
app.use(cors({
    exposedHeaders: ['X-Phase3-State-Token', 'X-Phase3-Lifecycle-Status'],
    origin(origin, cb) {
        // Allow same-origin requests (no Origin header) and allowlisted origins.
        if (!origin || ALLOWED_ORIGINS.has(origin)) return cb(null, true);
        return cb(null, false);
    },
    credentials: false,
}));
app.use('/api', createFetchSiteGuard(ALLOWED_ORIGINS));
// Body limits. A single 500 MB JSON parse blocks the one event loop for
// seconds and can take the process out of memory, and it applied to every
// route — including ones whose bodies are a few hundred bytes.
//
// Two routes genuinely carry bulk: a campaign import bundle (which contains
// the whole archive) and a base64 image upload. They get their own parser,
// mounted first — body-parser marks the request as parsed, so the general
// parser below skips it rather than re-reading it.
//
// The general limit still has to be generous: `PUT /campaigns/:id/state`
// sends the entire message array on every save, measured at 4.4 MB for a
// 1,465-message campaign, so it grows with the campaign.
const bulkJson = express.json({ limit: '512mb' });
app.use('/api/campaigns/import', bulkJson);
app.use('/api/assets/upload', bulkJson);
app.use(express.json({ limit: '64mb' }));
app.use(createCanonicalRecoveryRoutes(createRecoveryStatus({ dataRoot:DATA_DIR,freeze:campaignFreeze })));
app.use('/assets/portraits', express.static(PUBLIC_ASSETS_DIR));
// Scene images only. This was express.static over the whole campaign data
// directory, which served every state, archive and ledger file as well.
app.use(createCampaignAssetsRouter({ authority:coreAuthority }));
app.use(createCampaignFreezeRoutes({ freeze:campaignFreeze,directory:CAMPAIGNS_DIR,authority:coreAuthority }));
const phase4SqlEnabled=process.env.NARRATIVE_PHASE4_SQL_CORE==='1';
app.use(createCanonicalSchemaUpgradeRoutes(createSchemaUpgradeLifecycle({ dataRoot:DATA_DIR,lifetimeLease:dataLease,authority:coreAuthority,freeze:campaignFreeze,assetRoots:{ portraits:PUBLIC_ASSETS_DIR },enabled:phase4SqlEnabled })));
const continuationImport=createContinuationImport({ dataRoot:DATA_DIR,lifetimeLease:dataLease,authority:coreAuthority,enabled:phase4SqlEnabled });
app.use(createCanonicalContinuationRoutes(continuationImport));
const portableRoutes=createCanonicalPortableRoutes({ dataRoot:DATA_DIR,authority:coreAuthority,lifecycle:continuationImport,enabled:phase4SqlEnabled }),transferRoutes=createTransferRouter();
app.post('/api/campaigns/import',(req,res,next)=>portableRoutes(req,res,next),(req,res,next)=>transferRoutes(req,res,next));
app.use(createShadowLifecycleRoutes(createShadowLifecycle({ dataRoot:DATA_DIR,lifetimeLease:dataLease,authority:coreAuthority,freeze:campaignFreeze,cutoverEnabled:phase4SqlEnabled,sourceOptions:{ descriptorRoots:[BUNDLED_MODS_DIR,MODS_DIR],assetRoots:{ portraits:PUBLIC_ASSETS_DIR } } })));
app.use(createCanonicalRestoreRoutes({ authority:coreAuthority,lifecycle:createGenerationRestore({ dataRoot:DATA_DIR,lifetimeLease:dataLease,authority:coreAuthority,freeze:campaignFreeze,assetRoots:{ portraits:PUBLIC_ASSETS_DIR } }) }));
app.use(createCanonicalRollbackRoutes(createGenerationRollback({ dataRoot:DATA_DIR,lifetimeLease:dataLease,authority:coreAuthority,freeze:campaignFreeze,sourceOptions:{ descriptorRoots:[BUNDLED_MODS_DIR,MODS_DIR],assetRoots:{ portraits:PUBLIC_ASSETS_DIR } } })));
app.use(createCanonicalEmptyCampaignRoutes(createEmptyCampaignLifecycle({ dataRoot:DATA_DIR,lifetimeLease:dataLease,authority:coreAuthority,freeze:campaignFreeze,enabled:phase4SqlEnabled })));
app.use(createCanonicalDeleteRoutes(createGenerationDelete({ dataRoot:DATA_DIR,lifetimeLease:dataLease,authority:coreAuthority,freeze:campaignFreeze,enabled:phase4SqlEnabled,sourceOptions:{ assetRoots:{ portraits:PUBLIC_ASSETS_DIR } } })));
app.use('/api/campaigns/:id',campaignFreezeRequestScope(campaignFreeze));
app.use('/api/campaigns/:id',legacyRemainderRequestScope(CAMPAIGNS_DIR));
app.use('/api/campaigns/:id',captureLegacyShadowOperations(coreAuthority,{ onFailure:code=>console.warn('[CanonicalShadow]',code) }));
app.use(portableRoutes);
app.use(createCanonicalAuthorityRoutes(coreAuthority));
app.use(createNarratorDirectionRoutes(coreAuthority));
app.use('/api/campaigns/:id',rejectRetiredLegacyRoutes(coreAuthority));
app.use('/api/campaigns/:id', acceptanceWriteGuard(CAMPAIGNS_DIR));
app.use(createLifecycleRouter());
app.use(createAcceptanceRouter(undefined,coreAuthority,{ trackOptional:(id,action)=>campaignFreeze.track(id,'optional-writer',action) }));

// ─── Vector Search Init ───
try {
    initDb();
} catch (err) {
    console.error('[VectorStore] Init failed:', err.message);
    // The server still starts — keyword recall works without vectors — but
    // the user must be told semantic memory is off, not left to guess.
    markVectorStoreUnavailable(err.message);
}
registerLocationTable(serverTableRegistry);
warmupEmbedder().catch(err => console.error('[Embedder] Warmup failed:', err.message));
warmupTts().catch(err => console.error('[TTS] Warmup failed:', err.message));

// ─── Routes ───
app.use(createVaultRouter(vault));
app.use(createSettingsRouter());
app.use(createCampaignsRouter({ authority:coreAuthority }));
app.use(createArchiveRouter());
app.use(createChaptersRouter());
app.use(createTimelineRouter());
app.use(createFactsRouter());
app.use(createBackupsRouter());
app.use(createAssetsRouter());
app.use(createOverworldRouter());
app.use(createTransferRouter());
app.use(createDivergenceRouter());
app.use(createRulesRouter());
app.use(createLLMProxyRouter());
app.use(createEmbeddingRouter());
app.use(createTtsRouter());
app.use(createSceneImagesRouter(vault));
app.use('/api/mods', createModsRouter({ modsDir: MODS_DIR, appVersion: APP_VERSION, bundledModsDir: BUNDLED_MODS_DIR }));

// Phase 6.4 — register mod tables ONCE AT BOOT, not only as a side effect of
// `GET /api/mods`. Every other route that needs to know a mod table exists —
// the dynamic GET/PUT pair, the campaign-file suffix set, the transfer bundle —
// was previously blind until something happened to list the mods. A server
// process that had never served that route exported campaigns with every mod
// table missing. The mods route still re-registers on each call (that is how an
// install takes effect without a restart); this is the floor beneath it.
registerModTablesAtBoot();
function registerModTablesAtBoot() {
    try {
        const result = loadMods(MODS_DIR, APP_VERSION, undefined, BUNDLED_MODS_DIR);
        registerModTables(serverTableRegistry, result.mods);
    } catch (err) {
        // `loadMods` never throws; belt-and-braces. A failure here must not
        // stop the server from starting — it only means mod tables wait for
        // the first `GET /api/mods`, which is the old behaviour.
        console.error('[mods] boot-time table registration failed:', err.message);
    }
}

// Generic table routes (WO-P5-03 Step 2.2). Mounted AFTER every bespoke router
// so a descriptor's generic GET/PUT pair can never shadow archive.js,
// chapters.js, timeline.js, facts.js, overworld.js, divergence.js, or
// campaigns.js. With no descriptors registered (today) this mounts nothing.
app.use(mountGenericTableRoutes());

// Mod table routes (WO-P5-05 Step 3). A single dynamic GET/PUT pair that looks
// up the registry at request time, so mod tables installed after server start
// are reachable without a restart. Unregistered name → 404 before any path is
// built (§2 defence #3). Mounted in its own /mod-tables/ namespace so it can
// never shadow a built-in route. With no mod tables registered, every request
// is a 404 — no file is touched.
app.use(mountModTableRoutes());

// ─── Central Error Handler ───
app.use((err, _req, res, _next) => {
    serverError(res, err, 'Server');
});

// ─── Start ───
app.listen(PORT, BIND_HOST, () => {
    console.log(`[GM-Cockpit API] ✓ Running on http://${BIND_HOST}:${PORT}`);
    console.log(`[GM-Cockpit API]   Data dir: ${DATA_DIR}`);
});
