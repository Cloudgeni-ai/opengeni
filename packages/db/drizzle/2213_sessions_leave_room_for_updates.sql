-- deployment-mode: rolling
-- A turn updates its session row many times. Since 2210 to 2212 no index
-- contains the columns those updates change, so PostgreSQL can write the new
-- version beside the old one without touching any index, if the page has room.
-- Leave a quarter of each page free for that. This only changes the setting:
-- pages that are already full stay as they are, and the ones written from now
-- on keep the room.
ALTER TABLE sessions SET (fillfactor = 75);
