const guarded=['narrator_authority','narrator_profiles','narrator_directions','narrator_scope_state','narrator_turn_bindings'];
export const migration={ version:23,name:'narrator-direction',sql:`
CREATE TABLE narrator_authority (
 campaign TEXT PRIMARY KEY REFERENCES campaigns(id), schema_version INTEGER NOT NULL CHECK(schema_version=1),
 domain TEXT NOT NULL CHECK(domain='narrator-direction'), owner TEXT NOT NULL CHECK(owner='sqlite.narrator'),
 stage TEXT NOT NULL CHECK(stage IN('sqlite','retired')), epoch INTEGER NOT NULL CHECK(epoch>1), control_revision INTEGER NOT NULL CHECK(control_revision>0),
 verification TEXT NOT NULL, first_write INTEGER NOT NULL CHECK(first_write IN(0,1)), first_command TEXT, first_commit INTEGER,
 CHECK((first_write=0 AND first_command IS NULL AND first_commit IS NULL AND stage='sqlite') OR (first_write=1 AND first_command IS NOT NULL)),
 CHECK(first_command IS NULL OR live_id_valid(first_command,'command',campaign)),
 FOREIGN KEY(campaign,verification) REFERENCES provenance(campaign,id), FOREIGN KEY(campaign,first_commit) REFERENCES commits(campaign,sequence)
) STRICT;
CREATE TABLE narrator_profiles (
 campaign TEXT PRIMARY KEY REFERENCES campaigns(id), id TEXT NOT NULL CHECK(live_id_valid(id,'narrator-profile',campaign)),
 schema_version INTEGER NOT NULL CHECK(schema_version=1), text TEXT NOT NULL CHECK(length(text)<=2000), version INTEGER NOT NULL CHECK(version>0),
 provenance TEXT NOT NULL, source TEXT NOT NULL CHECK(source IN('default','mapped','user')), body_hash TEXT NOT NULL CHECK(length(body_hash)=64), approved INTEGER NOT NULL DEFAULT 1 CHECK(approved IN(0,1)),
 FOREIGN KEY(campaign,provenance) REFERENCES provenance(campaign,id)
) STRICT;
CREATE TABLE narrator_scope_state (
 campaign TEXT PRIMARY KEY REFERENCES campaigns(id), schema_version INTEGER NOT NULL CHECK(schema_version=1),
 session TEXT NOT NULL CHECK(live_id_valid(session,'narrator-session',campaign)), scene TEXT NOT NULL CHECK(live_id_valid(scene,'narrator-scene',campaign)),
 version INTEGER NOT NULL CHECK(version>0), content_revision INTEGER NOT NULL CHECK(content_revision>0), next_ordinal INTEGER NOT NULL CHECK(next_ordinal>0), provenance TEXT NOT NULL,
 FOREIGN KEY(campaign,provenance) REFERENCES provenance(campaign,id)
) STRICT;
CREATE TABLE narrator_directions (
 campaign TEXT NOT NULL REFERENCES campaigns(id), id TEXT NOT NULL CHECK(live_id_valid(id,'narrator-direction',campaign)), schema_version INTEGER NOT NULL CHECK(schema_version=1),
 kind TEXT NOT NULL CHECK(kind IN('guidance','continuity-request')), text TEXT NOT NULL CHECK(length(text)>0 AND length(text)<=800), body_hash TEXT NOT NULL CHECK(length(body_hash)=64),
 scope TEXT CHECK(scope IN('next-turn','scene','session')), scope_token TEXT,
 status TEXT NOT NULL CHECK(status IN('active','consumed','expired','removed','pending')), ordinal INTEGER NOT NULL CHECK(ordinal>0), version INTEGER NOT NULL CHECK(version>0),
 provenance TEXT NOT NULL, consumed_draft TEXT, terminal_reason TEXT, confirmation TEXT,
 PRIMARY KEY(campaign,id), UNIQUE(campaign,ordinal),
 CHECK((kind='continuity-request' AND scope IS NULL AND scope_token IS NULL AND status IN('pending','removed')) OR
 (kind='guidance' AND scope IS NOT NULL AND status<>'pending' AND ((scope='next-turn' AND scope_token IS NULL) OR
 (scope='scene' AND live_id_valid(scope_token,'narrator-scene',campaign)) OR (scope='session' AND live_id_valid(scope_token,'narrator-session',campaign))))),
 CHECK((status='consumed' AND consumed_draft IS NOT NULL AND scope='next-turn') OR (status<>'consumed' AND consumed_draft IS NULL)),
 CHECK((status IN('active','pending') AND terminal_reason IS NULL) OR (status NOT IN('active','pending') AND terminal_reason IS NOT NULL)),
 FOREIGN KEY(campaign,provenance) REFERENCES provenance(campaign,id), FOREIGN KEY(campaign,confirmation) REFERENCES provenance(campaign,id),
 FOREIGN KEY(campaign,consumed_draft) REFERENCES draft_sets(campaign,id)
) STRICT;
CREATE INDEX narrator_active_scope ON narrator_directions(campaign,status,kind,scope,scope_token,ordinal);
CREATE INDEX narrator_audit ON narrator_directions(campaign,ordinal);
CREATE INDEX narrator_activation ON provenance(campaign,writer);
CREATE TRIGGER narrator_activation_retained_update BEFORE UPDATE ON provenance WHEN OLD.writer='host.narrator-activation' BEGIN SELECT RAISE(ABORT,'retained-narrator-activation'); END;
CREATE TRIGGER narrator_activation_retained_delete BEFORE DELETE ON provenance WHEN OLD.writer='host.narrator-activation' BEGIN SELECT RAISE(ABORT,'retained-narrator-activation'); END;
CREATE TABLE narrator_turn_bindings (
 campaign TEXT NOT NULL, draft TEXT NOT NULL, schema_version INTEGER NOT NULL CHECK(schema_version=1), scope_version INTEGER NOT NULL CHECK(scope_version>=0),
 content_version INTEGER NOT NULL CHECK(content_version>=0), snapshot TEXT NOT NULL CHECK(json_valid(snapshot)), snapshot_hash TEXT NOT NULL CHECK(length(snapshot_hash)=64),
 provenance TEXT NOT NULL, begin_command TEXT NOT NULL CHECK(live_id_valid(begin_command,'command',campaign)),
 PRIMARY KEY(campaign,draft), FOREIGN KEY(campaign,draft) REFERENCES draft_sets(campaign,id), FOREIGN KEY(campaign,provenance) REFERENCES provenance(campaign,id)
) STRICT;
CREATE TRIGGER narrator_latch_retained BEFORE UPDATE ON narrator_authority WHEN OLD.first_write=1 AND
 (NEW.first_write<>1 OR NEW.first_command IS NOT OLD.first_command OR NEW.first_commit IS NOT OLD.first_commit OR NEW.owner<>OLD.owner OR NEW.stage<>'retired' OR NEW.epoch<OLD.epoch)
 BEGIN SELECT RAISE(ABORT,'immutable-narrator-latch'); END;
CREATE TRIGGER narrator_authority_retained BEFORE DELETE ON narrator_authority BEGIN SELECT RAISE(ABORT,'retained-narrator-control'); END;
CREATE TRIGGER narrator_scope_retained BEFORE DELETE ON narrator_scope_state BEGIN SELECT RAISE(ABORT,'retained-narrator-scope'); END;
CREATE TRIGGER narrator_profile_retained BEFORE DELETE ON narrator_profiles BEGIN SELECT RAISE(ABORT,'retained-narrator-profile'); END;
CREATE TRIGGER narrator_terminal BEFORE UPDATE ON narrator_directions WHEN OLD.status IN('consumed','expired','removed')
 BEGIN SELECT RAISE(ABORT,'terminal-narrator-direction'); END;
CREATE TRIGGER narrator_direction_retained BEFORE DELETE ON narrator_directions BEGIN SELECT RAISE(ABORT,'retained-narrator-direction'); END;
CREATE TRIGGER narrator_binding_immutable_update BEFORE UPDATE ON narrator_turn_bindings BEGIN SELECT RAISE(ABORT,'immutable-narrator-binding'); END;
CREATE TRIGGER narrator_binding_immutable_delete BEFORE DELETE ON narrator_turn_bindings BEGIN SELECT RAISE(ABORT,'immutable-narrator-binding'); END;
`+guarded.flatMap(table=>['INSERT','UPDATE','DELETE'].map(operation=>`CREATE TRIGGER ${table}_guard_${operation.toLowerCase()} BEFORE ${operation} ON ${table} BEGIN SELECT CASE WHEN (SELECT gate FROM campaign_storage WHERE campaign=${operation==='DELETE'?'OLD':'NEW'}.campaign)<>'ready' AND live_narrator_restore(${operation==='DELETE'?'OLD':'NEW'}.campaign)<>1 THEN RAISE(ABORT,'narrator-writes-disabled') END; SELECT live_narrator_write(${operation==='DELETE'?'OLD':'NEW'}.campaign,'${table}'); END;`)).join('\n') };
