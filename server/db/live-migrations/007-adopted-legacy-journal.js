export const migration={ version:7,name:'adopted-legacy-operational-journal',sql:`
CREATE TABLE adopted_legacy_control (
 campaign TEXT PRIMARY KEY REFERENCES campaigns(id),instance TEXT NOT NULL,storage_token TEXT NOT NULL,
 head TEXT NOT NULL,high_water INTEGER NOT NULL CHECK(high_water>=0),journal_generation INTEGER NOT NULL CHECK(journal_generation>=0),
 version INTEGER NOT NULL CHECK(version>0),source_digest TEXT NOT NULL,file_version INTEGER NOT NULL CHECK(file_version>=0)
) STRICT;
CREATE TABLE adopted_legacy_commands (
 campaign TEXT NOT NULL REFERENCES campaigns(id),operation_key TEXT NOT NULL,command_id TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN('pending','completed','recovery-required')),acknowledged INTEGER NOT NULL CHECK(acknowledged IN(0,1)),
 semantic_digest TEXT NOT NULL,record TEXT NOT NULL,
 PRIMARY KEY(campaign,operation_key),UNIQUE(campaign,command_id)
) STRICT;
CREATE INDEX adopted_legacy_pending ON adopted_legacy_commands(campaign,status,acknowledged);
CREATE INDEX adopted_legacy_candidate ON adopted_legacy_commands(campaign,json_extract(record,'$.frozen.candidate.setId'),json_extract(record,'$.frozen.candidate.revisionId'));
CREATE TABLE adopted_legacy_file_intents (
 campaign TEXT NOT NULL REFERENCES campaigns(id),operation_key TEXT NOT NULL,command_id TEXT NOT NULL CHECK(live_id_valid(command_id,'command',campaign)),
 target TEXT NOT NULL,domain TEXT NOT NULL CHECK(domain IN('draft-messages','identity-control')),semantic_format TEXT NOT NULL,
 semantic TEXT NOT NULL,semantic_digest TEXT NOT NULL,source_version TEXT NOT NULL,after_version TEXT NOT NULL,
 after_bytes TEXT NOT NULL,result TEXT NOT NULL,epoch INTEGER NOT NULL,storage_generation TEXT NOT NULL,storage_nonce TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN('pending','completed')),
 PRIMARY KEY(campaign,operation_key)
) STRICT;
CREATE TRIGGER adopted_legacy_semantic_immutable BEFORE UPDATE ON adopted_legacy_commands
 WHEN NEW.semantic_digest<>OLD.semantic_digest OR NEW.command_id<>OLD.command_id
 BEGIN SELECT RAISE(ABORT,'immutable-legacy-command-identity'); END;
CREATE TRIGGER adopted_legacy_command_retained BEFORE DELETE ON adopted_legacy_commands BEGIN SELECT RAISE(ABORT,'retained-legacy-command'); END;
CREATE TRIGGER adopted_legacy_file_intent_immutable BEFORE UPDATE ON adopted_legacy_file_intents
 WHEN NEW.campaign<>OLD.campaign OR NEW.operation_key<>OLD.operation_key OR NEW.command_id<>OLD.command_id
 OR NEW.target<>OLD.target OR NEW.domain<>OLD.domain OR NEW.semantic_format<>OLD.semantic_format
 OR NEW.semantic<>OLD.semantic OR NEW.semantic_digest<>OLD.semantic_digest OR NEW.source_version<>OLD.source_version
 OR NEW.after_version<>OLD.after_version OR NEW.after_bytes<>OLD.after_bytes OR NEW.result<>OLD.result OR NEW.epoch<>OLD.epoch
 OR NEW.storage_generation<>OLD.storage_generation OR NEW.storage_nonce<>OLD.storage_nonce
 OR OLD.status='completed' AND NEW.status<>'completed'
 BEGIN SELECT RAISE(ABORT,'immutable-legacy-file-intent'); END;
CREATE TRIGGER adopted_legacy_file_intent_retained BEFORE DELETE ON adopted_legacy_file_intents BEGIN SELECT RAISE(ABORT,'retained-legacy-file-intent'); END;
` };
