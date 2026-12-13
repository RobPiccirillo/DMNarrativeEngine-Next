export const migration={ version:13,name:'sealed-shadow-refresh',sql:`
CREATE TABLE shadow_refreshes (
 campaign TEXT NOT NULL REFERENCES campaigns(id),refresh_key TEXT NOT NULL,observation INTEGER NOT NULL REFERENCES shadow_observations(ordinal),
 source_digest TEXT NOT NULL CHECK(length(source_digest)=64),record TEXT NOT NULL CHECK(json_valid(record)),record_digest TEXT NOT NULL CHECK(length(record_digest)=64),
 commit_sequence INTEGER NOT NULL,command_id TEXT NOT NULL CHECK(live_id_valid(command_id,'command',campaign)),container_id TEXT,
 PRIMARY KEY(campaign,refresh_key),UNIQUE(campaign,observation),UNIQUE(campaign,commit_sequence),
 FOREIGN KEY(campaign,commit_sequence) REFERENCES commits(campaign,sequence),FOREIGN KEY(campaign,container_id) REFERENCES entities(campaign,id)
) STRICT;
CREATE TRIGGER shadow_refresh_candidate BEFORE INSERT ON shadow_refreshes WHEN
 (SELECT count(*) FROM domain_authority WHERE campaign=NEW.campaign AND stage='shadow' AND first_write=0)<>6
 OR (SELECT gate FROM campaign_storage WHERE campaign=NEW.campaign) IS NOT 'candidate'
 OR NOT EXISTS(SELECT 1 FROM shadow_observations WHERE campaign=NEW.campaign AND ordinal=NEW.observation AND fingerprint=NEW.source_digest)
 BEGIN SELECT RAISE(ABORT,'shadow-refresh-not-candidate'); END;
CREATE TRIGGER shadow_refresh_immutable_update BEFORE UPDATE ON shadow_refreshes BEGIN SELECT RAISE(ABORT,'immutable-shadow-refresh'); END;
CREATE TRIGGER shadow_refresh_immutable_delete BEFORE DELETE ON shadow_refreshes BEGIN SELECT RAISE(ABORT,'immutable-shadow-refresh'); END;
` };
