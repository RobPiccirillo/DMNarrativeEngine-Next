export const migration={ version:19,name:'displaced-acceptance-replay',sql:`
ALTER TABLE acceptance_preparations ADD COLUMN disposition TEXT NOT NULL DEFAULT 'current' CHECK(disposition IN('current','displaced'));
CREATE INDEX acceptance_current_status ON acceptance_preparations(campaign,status) WHERE disposition='current';
CREATE TRIGGER displaced_acceptance_no_update BEFORE UPDATE ON acceptance_preparations WHEN OLD.disposition='displaced' BEGIN SELECT RAISE(ABORT,'immutable-displaced-acceptance'); END;
CREATE TRIGGER displaced_acceptance_no_delete BEFORE DELETE ON acceptance_preparations WHEN OLD.disposition='displaced' BEGIN SELECT RAISE(ABORT,'retained-displaced-acceptance'); END;
` };
