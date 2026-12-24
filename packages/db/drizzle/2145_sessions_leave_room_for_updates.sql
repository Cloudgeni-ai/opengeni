-- deployment-mode: rolling
-- A turn updates its session row many times. Once 2210 to 2212 are done, no
-- index contains the columns those updates change, so PostgreSQL can write the
-- new version beside the old one without touching any index, if the page has
-- room. This one comes first, by number, so that the index migrations stay the
-- last ones and can wait until after a rollout.
-- Leave a quarter of each page free for that. This only changes the setting:
-- pages that are already full stay as they are, and the ones written from now
-- on keep the room.
ALTER TABLE sessions SET (fillfactor = 75);
