UPDATE groups
SET mode = 'private', is_private = 1, invite_active = 0, access_version = access_version + 1
WHERE mode = 'passcode';
UPDATE groups SET passcode_hash = NULL WHERE passcode_hash IS NOT NULL;
