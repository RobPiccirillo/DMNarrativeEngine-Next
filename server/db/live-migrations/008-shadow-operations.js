export const migration={ version:8,name:'durable-closed-shadow-operations',sql:`
CREATE TABLE shadow_operations (
 campaign TEXT NOT NULL REFERENCES campaigns(id),operation_key TEXT NOT NULL,ordinal INTEGER NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN('acceptance','maintenance')),before_head TEXT NOT NULL,after_head TEXT NOT NULL,
 source_version TEXT NOT NULL,closed_digest TEXT NOT NULL,record TEXT NOT NULL,
 observation INTEGER NOT NULL REFERENCES shadow_observations(ordinal),
 status TEXT NOT NULL CHECK(status IN('captured','projected','compared','divergent')),
 projected_commit INTEGER,
 PRIMARY KEY(campaign,operation_key),FOREIGN KEY(campaign,projected_commit) REFERENCES commits(campaign,sequence)
) STRICT;
CREATE INDEX shadow_operation_order ON shadow_operations(campaign,ordinal,operation_key);
CREATE INDEX shadow_operation_pending ON shadow_operations(campaign,status,ordinal);
CREATE UNIQUE INDEX shadow_operation_commit ON shadow_operations(campaign,projected_commit) WHERE projected_commit IS NOT NULL;
CREATE TRIGGER shadow_operation_facts_immutable BEFORE UPDATE ON shadow_operations
 WHEN NEW.campaign<>OLD.campaign OR NEW.operation_key<>OLD.operation_key OR NEW.ordinal<>OLD.ordinal OR NEW.kind<>OLD.kind
 OR NEW.before_head<>OLD.before_head OR NEW.after_head<>OLD.after_head OR NEW.source_version<>OLD.source_version
 OR NEW.closed_digest<>OLD.closed_digest OR NEW.record<>OLD.record OR NEW.observation<>OLD.observation
 BEGIN SELECT RAISE(ABORT,'immutable-shadow-operation-facts'); END;
CREATE TRIGGER shadow_projection_commit_immutable BEFORE UPDATE ON shadow_operations
 WHEN OLD.projected_commit IS NOT NULL AND NEW.projected_commit IS NOT OLD.projected_commit
 OR NEW.projected_commit IS NOT OLD.projected_commit AND (OLD.status<>'captured' OR NEW.status<>'projected')
 BEGIN SELECT RAISE(ABORT,'immutable-shadow-projection-commit'); END;
CREATE TRIGGER shadow_operation_retained BEFORE DELETE ON shadow_operations BEGIN SELECT RAISE(ABORT,'retained-shadow-operation'); END;
` };
