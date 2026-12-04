export const migration={ version:4,name:'host-issued-record-aliases',sql:`
CREATE TABLE runtime_aliases (
 campaign TEXT NOT NULL REFERENCES campaigns(id),kind TEXT NOT NULL CHECK(kind IN('entity','item')),alias TEXT NOT NULL,
 canonical_id TEXT NOT NULL,command_id TEXT NOT NULL CHECK(live_id_valid(command_id,'command',campaign)),
 PRIMARY KEY(campaign,kind,alias),UNIQUE(campaign,kind,canonical_id),CHECK(live_id_valid(canonical_id,kind,campaign))
) STRICT;
CREATE TRIGGER runtime_alias_target BEFORE INSERT ON runtime_aliases WHEN
 (NEW.kind='entity' AND NOT EXISTS(SELECT 1 FROM entities WHERE campaign=NEW.campaign AND id=NEW.canonical_id)) OR
 (NEW.kind='item' AND NOT EXISTS(SELECT 1 FROM items WHERE campaign=NEW.campaign AND id=NEW.canonical_id)) OR
 EXISTS(SELECT 1 FROM identity_adoptions WHERE campaign=NEW.campaign AND kind=NEW.kind AND compatibility_ref=NEW.alias)
 BEGIN SELECT RAISE(ABORT,'canonical-alias-already-consumed'); END;
CREATE TRIGGER runtime_alias_immutable_update BEFORE UPDATE ON runtime_aliases BEGIN SELECT RAISE(ABORT,'immutable-runtime-alias'); END;
CREATE TRIGGER runtime_alias_immutable_delete BEFORE DELETE ON runtime_aliases BEGIN SELECT RAISE(ABORT,'immutable-runtime-alias'); END;
`+['INSERT','UPDATE','DELETE'].map(operation=>{
    const ref=operation==='DELETE'?'OLD':'NEW';
    return `CREATE TRIGGER runtime_aliases_core_${operation.toLowerCase()} BEFORE ${operation} ON runtime_aliases WHEN EXISTS(SELECT 1 FROM domain_authority WHERE campaign=${ref}.campaign AND stage IN('sqlite','retired')) BEGIN SELECT CASE WHEN (SELECT gate FROM campaign_storage WHERE campaign=${ref}.campaign)<>'ready' THEN RAISE(ABORT,'core-writes-disabled') END; SELECT live_core_write(${ref}.campaign); END;`;
}).join('\n') };
