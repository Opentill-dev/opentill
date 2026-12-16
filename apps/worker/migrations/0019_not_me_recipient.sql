-- W-04 (final audit): a "this was not me" link is sent to the user and to the owners of the user's stores. The link
-- now remembers who it was sent to, so a co-owner's link cancels open wallet changes only in stores that co-owner owns
-- too. NULL (links made before this migration) means the user's own link, as before; those expire within the hold.
ALTER TABLE not_me_links ADD COLUMN recipient_user_id TEXT REFERENCES users(id);
