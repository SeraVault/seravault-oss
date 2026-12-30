-- ============================================================================
-- SeraVault document store for Supabase
-- ============================================================================
-- The app works with documents (files, folders, contacts, ...) through
-- src/backend/BackendInterface.ts. This stores them in one table and gives them
-- access rules.
--
--   * Every write goes through vault_apply(), which checks it in check_write().
--     Clients have no direct access to any table here except their own row in
--     vault_cursors.
--   * Every write also updates `feed`: one row per person per document they can
--     see. vault_pull() returns what changed since a cursor, including documents
--     the person has lost access to. That is what offline sync runs on.
--   * check_write() and readers() are the access rules. `npm run test:supabase`
--     tests them.
--
-- The earlier tables (public.files, public.users, ...) were never usable by the
-- app. They are left in place, but clients can no longer reach them.

CREATE SCHEMA IF NOT EXISTS sv;
REVOKE ALL ON SCHEMA sv FROM PUBLIC;
SET search_path = sv, public, extensions;

-- ============================================================================
-- TABLES
-- ============================================================================

CREATE TABLE sv.docs (
  coll       TEXT NOT NULL,           -- 'files', 'files/<id>/messages', 'users/<uid>/private', ...
  id         TEXT NOT NULL,
  data       JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (coll, id)
);
CREATE INDEX docs_owner        ON sv.docs (coll, (data->>'owner'));
CREATE INDEX docs_shared       ON sv.docs USING gin ((data->'sharedWith'));
CREATE INDEX docs_blob         ON sv.docs ((data->>'storagePath')) WHERE data->>'storagePath' <> '';
CREATE INDEX docs_message_blob ON sv.docs ((data#>>'{fileMetadata,storagePath}')) WHERE data ? 'fileMetadata';
CREATE INDEX docs_to_email     ON sv.docs (lower(data->>'toEmail')) WHERE coll IN ('contactRequests', 'userInvitations');
CREATE INDEX docs_recipient    ON sv.docs ((data->>'recipientId')) WHERE coll = 'notifications';
CREATE INDEX docs_chat_session ON sv.docs ((data->>'chatId')) WHERE coll = 'activeChatSessions';

-- What each person can see, and when it last changed for them.
CREATE TABLE sv.feed (
  user_id TEXT NOT NULL,
  coll    TEXT NOT NULL,
  id      TEXT NOT NULL,
  seq     BIGINT NOT NULL,
  gone    BOOLEAN NOT NULL,
  PRIMARY KEY (user_id, coll, id)
);
CREATE INDEX feed_seq ON sv.feed (user_id, seq);

-- The last feed number given to each person. Its row lock is held until commit,
-- so one person's numbers always become visible in order and none is skipped.
-- It is also the only table published to Realtime: "something changed, pull".
CREATE TABLE public.vault_cursors (
  user_id TEXT PRIMARY KEY,
  seq     BIGINT NOT NULL DEFAULT 0
);
ALTER TABLE public.vault_cursors ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.vault_cursors FROM anon, authenticated;
GRANT SELECT ON public.vault_cursors TO authenticated;
CREATE POLICY "Own cursor only" ON public.vault_cursors
  FOR SELECT TO authenticated USING (user_id = (SELECT auth.uid())::text);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    CREATE PUBLICATION supabase_realtime;
  END IF;
  ALTER PUBLICATION supabase_realtime ADD TABLE public.vault_cursors;
END $$;

-- Feed changes made by the current transaction, numbered at its end.
CREATE TABLE sv.touched (
  tx BIGINT NOT NULL, user_id TEXT NOT NULL, coll TEXT NOT NULL, id TEXT NOT NULL, gone BOOLEAN NOT NULL,
  PRIMARY KEY (tx, user_id, coll, id)
);

-- Batches already applied, so a device can safely resend after losing the reply.
CREATE TABLE sv.batches (
  user_id TEXT NOT NULL, id UUID NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);

CREATE TABLE sv.rate_limits (key TEXT PRIMARY KEY, started_at TIMESTAMPTZ NOT NULL, used INT NOT NULL);

CREATE TABLE sv.email_tokens (
  token TEXT PRIMARY KEY, user_id UUID NOT NULL,
  email TEXT NOT NULL,               -- differs from the account's address when changing it
  expires_at TIMESTAMPTZ NOT NULL, used BOOLEAN NOT NULL DEFAULT false
);

-- Mail and push messages waiting for the vault-worker Edge Function.
CREATE TABLE sv.outgoing (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('mail', 'push')),
  recipient TEXT NOT NULL,           -- mail: address; push: user id
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  taken_at TIMESTAMPTZ, sent_at TIMESTAMPTZ, attempts INT NOT NULL DEFAULT 0, error TEXT
);
CREATE INDEX outgoing_waiting ON sv.outgoing (id) WHERE sent_at IS NULL;

-- worker_url and worker_secret: where to announce new outgoing messages.
CREATE TABLE sv.settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE sv.texts (lang TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (lang, key));

-- ============================================================================
-- VALUES
-- ============================================================================
-- Special values sent by the client (src/backend/supabase/values.ts):
--   {"$ts": iso}  {"$now": true}  {"$delete": true}  {"$inc": n}  {"$union": [..]}  {"$remove": [..]}

CREATE FUNCTION sv.fail(code TEXT, http INT DEFAULT 400) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE = 'PT' || http, MESSAGE = code;
END $$;

CREATE FUNCTION sv.ts(t TIMESTAMPTZ DEFAULT now()) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('$ts', to_char(t AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
$$;

CREATE FUNCTION sv.obj(v JSONB) RETURNS JSONB LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN jsonb_typeof(v) = 'object' THEN v ELSE '{}'::jsonb END
$$;

CREATE FUNCTION sv.list(v JSONB) RETURNS TEXT[] LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN jsonb_typeof(v) = 'array'
    THEN ARRAY(SELECT jsonb_array_elements_text(v)) ELSE '{}'::text[] END
$$;

CREATE FUNCTION sv.keys(v JSONB) RETURNS TEXT[] LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY(SELECT jsonb_object_keys(obj(v)))
$$;

CREATE FUNCTION sv.has(arr JSONB, x TEXT) RETURNS BOOLEAN LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(jsonb_typeof(arr) = 'array' AND arr ? x, false)
$$;

-- NULL means "remove this field".
CREATE FUNCTION sv.resolve(old JSONB, val JSONB, deep BOOLEAN) RETURNS JSONB LANGUAGE plpgsql STABLE AS $$
DECLARE k TEXT; v JSONB; r JSONB; item JSONB;
BEGIN
  IF jsonb_typeof(val) <> 'object' THEN RETURN val; END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(val)) = 1 THEN
    k := (SELECT jsonb_object_keys(val));
    CASE k
      WHEN '$ts' THEN RETURN val;
      WHEN '$now' THEN RETURN ts();
      WHEN '$delete' THEN RETURN NULL;
      WHEN '$inc' THEN
        RETURN to_jsonb(CASE WHEN jsonb_typeof(old) = 'number' THEN old::numeric ELSE 0 END + (val->>k)::numeric);
      WHEN '$union' THEN
        r := CASE WHEN jsonb_typeof(old) = 'array' THEN old ELSE '[]'::jsonb END;
        FOR item IN SELECT * FROM jsonb_array_elements(val->k) LOOP
          IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(r) e WHERE e = item) THEN
            r := r || jsonb_build_array(item);
          END IF;
        END LOOP;
        RETURN r;
      WHEN '$remove' THEN
        RETURN (SELECT coalesce(jsonb_agg(e ORDER BY n), '[]'::jsonb)
                FROM jsonb_array_elements(CASE WHEN jsonb_typeof(old) = 'array' THEN old ELSE '[]'::jsonb END)
                     WITH ORDINALITY AS t(e, n)
                WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(val->k) x WHERE x = e));
      ELSE NULL;
    END CASE;
  END IF;
  r := CASE WHEN deep AND val <> '{}'::jsonb AND NOT obj(old) ? '$ts' THEN obj(old) ELSE '{}'::jsonb END;
  FOR k, v IN SELECT * FROM jsonb_each(val) LOOP
    v := resolve(r->k, v, deep);
    r := CASE WHEN v IS NULL THEN r - k ELSE r || jsonb_build_object(k, v) END;
  END LOOP;
  RETURN r;
END $$;

-- One "a.b.c" entry of an update.
CREATE FUNCTION sv.set_path(old JSONB, path TEXT[], val JSONB) RETURNS JSONB LANGUAGE plpgsql STABLE AS $$
DECLARE o JSONB := obj(old); v JSONB;
BEGIN
  IF cardinality(path) = 1 THEN
    v := resolve(o->path[1], val, false);
    RETURN CASE WHEN v IS NULL THEN o - path[1] ELSE o || jsonb_build_object(path[1], v) END;
  END IF;
  RETURN o || jsonb_build_object(path[1], set_path(o->path[1], path[2:], val));
END $$;

-- Fields that differ between two maps, and whether they are all in `allowed`.
CREATE FUNCTION sv.changed(a JSONB, b JSONB) RETURNS TEXT[] LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY(SELECT k FROM (SELECT jsonb_object_keys(obj(a)) k UNION SELECT jsonb_object_keys(obj(b))) s
               WHERE obj(a)->k IS DISTINCT FROM obj(b)->k)
$$;
CREATE FUNCTION sv.only_keys(a JSONB, b JSONB, VARIADIC allowed TEXT[]) RETURNS BOOLEAN LANGUAGE sql IMMUTABLE AS $$
  SELECT changed(a, b) <@ allowed
$$;

-- ============================================================================
-- WHO CAN READ
-- ============================================================================

CREATE FUNCTION sv.auth_email(uid TEXT) RETURNS TEXT LANGUAGE sql STABLE AS $$
  SELECT lower(coalesce((SELECT email FROM auth.users u WHERE u.id::text = uid), ''))
$$;

CREATE FUNCTION sv.uid_by_email(addr TEXT) RETURNS TEXT LANGUAGE sql STABLE AS $$
  SELECT id::text FROM auth.users WHERE lower(email) = lower(addr) AND addr <> '' LIMIT 1
$$;

CREATE FUNCTION sv.doc(c TEXT, i TEXT) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT data FROM docs WHERE coll = c AND id = i
$$;

-- Everyone whose app should hold this document (the "list" rules).
CREATE FUNCTION sv.readers(c TEXT, i TEXT, d JSONB) RETURNS TEXT[] LANGUAGE plpgsql STABLE AS $$
DECLARE p TEXT[] := string_to_array(c, '/'); r TEXT[];
BEGIN
  r := CASE
    WHEN c = 'files' THEN ARRAY[d->>'owner'] || list(d->'sharedWith') || list(d->'participants')
    WHEN c = 'folders' THEN ARRAY[d->>'owner'] || list(d->'sharedWith')
    WHEN c LIKE 'files/%/messages' THEN list(doc('files', p[2])->'participants')
    WHEN c = 'users' THEN ARRAY[i]
    WHEN p[1] = 'users' AND cardinality(p) = 3 THEN ARRAY[p[2]]
    WHEN c = 'groups' THEN ARRAY[d->>'owner'] || list(d->'members') || keys(d->'memberKeys')
    WHEN c = 'sharingHistory' THEN ARRAY[d->>'owner']
    WHEN c = 'formTemplates' THEN ARRAY[d->>'author'] || list(d->'sharedWith')
    WHEN c IN ('customTemplates', 'activeChatSessions') THEN ARRAY[d->>'userId']
    WHEN c = 'notifications' THEN ARRAY[d->>'recipientId']
    WHEN c = 'contacts' THEN ARRAY[d->>'userId1', d->>'userId2']
    WHEN c = 'contactSettings' THEN ARRAY[i]
    WHEN c IN ('contactRequests', 'userInvitations')
      THEN ARRAY[d->>'fromUserId', d->>'toUserId', uid_by_email(d->>'toEmail')]
    ELSE '{}'::text[]
  END;
  RETURN ARRAY(SELECT DISTINCT u FROM unnest(r) u WHERE u IS NOT NULL AND u <> '');
END $$;

-- Reading one document by its id allows a little more than listing.
CREATE FUNCTION sv.can_get(uid TEXT, c TEXT, i TEXT, d JSONB) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT uid = ANY (readers(c, i, d))
    -- An invited person opens the invitation from its link, before it is theirs.
    OR c IN ('contactRequests', 'userInvitations')
    OR (c IN ('formTemplates', 'customTemplates') AND d->'isPublic' = 'true')
$$;

-- ============================================================================
-- WHO CAN WRITE  (old = NULL: create, new = NULL: delete)
-- ============================================================================

CREATE FUNCTION sv.acl_level(uid TEXT, d JSONB) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN d->>'owner' = uid THEN 'owner'
              WHEN NOT has(d->'sharedWith', uid) THEN 'none'
              ELSE coalesce(obj(d->'permissions')->>uid, 'read') END
$$;

CREATE FUNCTION sv.is_encrypted(v JSONB) RETURNS BOOLEAN LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(jsonb_typeof(v) = 'object' AND jsonb_typeof(v->'ciphertext') = 'string'
                  AND jsonb_typeof(v->'nonce') = 'string', false)
$$;

CREATE FUNCTION sv.check_file(uid TEXT, old JSONB, new JSONB) RETURNS BOOLEAN LANGUAGE plpgsql STABLE AS $$
DECLARE
  lvl TEXT; member BOOLEAN; chat BOOLEAN; owner TEXT := old->>'owner'; diff TEXT[];
BEGIN
  IF old IS NULL THEN
    chat := coalesce(new->>'fileType' = 'chat', false);
    RETURN new->>'owner' = uid
      AND has(new->'sharedWith', uid) AND jsonb_array_length(new->'sharedWith') <= 100
      AND obj(new->'encryptedKeys') ? uid
      AND CASE WHEN chat THEN
            new ?& ARRAY['name', 'size', 'createdAt', 'participants', 'type', 'createdBy']
            AND new->>'type' IN ('individual', 'group')
            AND has(new->'participants', uid) AND jsonb_array_length(new->'participants') >= 2
            AND new->>'createdBy' = uid
          ELSE
            new ?& ARRAY['name', 'size', 'createdAt', 'storagePath', 'parent']
            AND jsonb_typeof(new->'storagePath') = 'string'
            AND jsonb_typeof(new->'parent') IN ('null', 'string')
          END
      AND (NOT new ? 'userFolders' OR obj(new->'userFolders') ? uid)
      AND (NOT new ? 'userFavorites' OR obj(new->'userFavorites') ? uid)
      AND (NOT new ? 'userNames' OR obj(new->'userNames') ? uid)
      AND (NOT new ? 'permissions' OR jsonb_typeof(new->'permissions') = 'object');
  END IF;

  IF owner = uid THEN RETURN true; END IF;  -- the owner may change or delete anything
  IF new IS NULL THEN RETURN false; END IF;

  lvl := acl_level(uid, old);
  member := lvl <> 'none';
  chat := coalesce(old->>'fileType' = 'chat', false) AND has(old->'participants', uid);
  diff := changed(old, new);

  RETURN
    -- write: contents, never sharing or ownership
    (lvl IN ('write', 'full') AND diff <@ ARRAY['name', 'size', 'storagePath', 'encryptedContent',
                                                'lastModified', 'version', 'contentUpdatedAt'])
    -- full: who it is shared with, never the permission levels
    OR (lvl = 'full' AND diff <@ ARRAY['sharedWith', 'encryptedKeys', 'userFolders', 'userFavorites',
                                       'userNames', 'userTags', 'lastModified']
        AND has(new->'sharedWith', owner) AND jsonb_array_length(new->'sharedWith') <= 100)
    -- leave a shared file: only your own access and key
    OR (has(old->'sharedWith', uid) AND diff <@ ARRAY['sharedWith', 'encryptedKeys', 'lastModified']
        AND jsonb_typeof(new->'sharedWith') = 'array' AND NOT has(new->'sharedWith', uid)
        AND has(new->'sharedWith', owner)
        AND only_keys(old->'encryptedKeys', new->'encryptedKeys', uid))
    OR (member AND diff <@ ARRAY['archivedBy'] AND jsonb_typeof(new->'archivedBy') = 'array')
    OR (member AND diff <@ ARRAY['isFavorite', 'lastModified'] AND jsonb_typeof(new->'isFavorite') = 'boolean')
    -- your own favourite, folder, tags and name for it
    OR (member AND diff <@ ARRAY['userFavorites', 'lastModified']
        AND jsonb_typeof(obj(new->'userFavorites')->uid) = 'boolean'
        AND only_keys(old->'userFavorites', new->'userFavorites', uid))
    OR (member AND diff <@ ARRAY['userFolders', 'lastModified']
        AND obj(new->'userFolders') ? uid AND only_keys(old->'userFolders', new->'userFolders', uid))
    OR (member AND diff <@ ARRAY['userTags']
        AND is_encrypted(obj(new->'userTags')->uid) AND only_keys(old->'userTags', new->'userTags', uid))
    OR (member AND diff <@ ARRAY['userNames', 'lastModified']
        AND is_encrypted(obj(new->'userNames')->uid) AND only_keys(old->'userNames', new->'userNames', uid))
    -- chats: message times, and leaving
    OR (chat AND diff <@ ARRAY['lastMessageAt', 'lastModified'])
    OR (chat AND diff <@ ARRAY['participants', 'sharedWith', 'encryptedKeys', 'lastModified']
        AND NOT has(new->'participants', uid) AND has(new->'participants', owner)
        AND jsonb_typeof(new->'sharedWith') = 'array' AND NOT has(new->'sharedWith', uid)
        AND only_keys(old->'encryptedKeys', new->'encryptedKeys', uid));
END $$;

CREATE FUNCTION sv.check_folder(uid TEXT, old JSONB, new JSONB) RETURNS BOOLEAN LANGUAGE plpgsql STABLE AS $$
DECLARE lvl TEXT; diff TEXT[];
BEGIN
  IF old IS NULL THEN
    RETURN new->>'owner' = uid AND new ?& ARRAY['name', 'parent', 'createdAt']
      AND jsonb_typeof(new->'parent') IN ('null', 'string')
      AND (NOT new ? 'sharedWith'
           OR (has(new->'sharedWith', uid) AND jsonb_array_length(new->'sharedWith') <= 100))
      AND (NOT new ? 'permissions' OR jsonb_typeof(new->'permissions') = 'object');
  END IF;
  IF old->>'owner' = uid THEN RETURN true; END IF;
  IF new IS NULL THEN RETURN false; END IF;
  lvl := acl_level(uid, old);
  diff := changed(old, new);
  RETURN
    (lvl <> 'none' AND diff <@ ARRAY['userFolders']
      AND obj(new->'userFolders') ? uid AND only_keys(old->'userFolders', new->'userFolders', uid))
    OR (lvl IN ('write', 'full') AND diff <@ ARRAY['name', 'lastModified', 'updatedAt'])
    OR (lvl = 'full' AND diff <@ ARRAY['sharedWith', 'encryptedKeys', 'userFolders', 'lastModified']
        AND has(new->'sharedWith', old->>'owner') AND jsonb_array_length(new->'sharedWith') <= 100);
END $$;

CREATE FUNCTION sv.check_message(uid TEXT, chat JSONB, old JSONB, new JSONB) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT has(chat->'participants', uid) AND CASE
    WHEN old IS NULL THEN new->>'senderId' = uid AND new ?& ARRAY['encryptedContent', 'timestamp', 'type']
                          AND new->>'type' IN ('text', 'file', 'system')
    WHEN new IS NULL THEN old->>'senderId' = uid
    ELSE (old->>'senderId' = uid AND only_keys(old, new, 'encryptedContent', 'editedAt'))
      OR (only_keys(old, new, 'readBy') AND obj(new->'readBy') ? uid)
      OR (only_keys(old, new, 'reactions') AND jsonb_typeof(new->'reactions') = 'object')
  END
$$;

CREATE FUNCTION sv.check_contact(uid TEXT, i TEXT, old JSONB, new JSONB) RETURNS BOOLEAN LANGUAGE plpgsql STABLE AS $$
DECLARE ids TEXT[] := string_to_array(i, '_'); other TEXT; d JSONB := coalesce(new, old);
BEGIN
  -- The id is "<smaller uid>_<larger uid>" and must describe the document.
  IF NOT coalesce(cardinality(ids) = 2 AND uid = ANY (ids) AND ids[1] COLLATE "C" < ids[2] COLLATE "C"
                  AND coalesce(old, new)->>'userId1' = ids[1] AND coalesce(old, new)->>'userId2' = ids[2], false)
  THEN RETURN false; END IF;
  other := CASE WHEN uid = ids[1] THEN ids[2] ELSE ids[1] END;

  -- A block belongs to whoever placed it.
  IF old->>'status' = 'blocked' AND coalesce(old->>'blockedByUserId', uid) <> uid THEN RETURN false; END IF;
  IF new IS NULL THEN RETURN true; END IF;
  IF new->>'status' = 'blocked' AND new->>'blockedByUserId' IS DISTINCT FROM uid THEN RETURN false; END IF;

  IF old IS NULL THEN
    RETURN new ?& ARRAY['user1Email', 'user2Email', 'user1DisplayName', 'user2DisplayName', 'status',
                        'initiatorUserId', 'createdAt', 'lastInteractionAt']
      AND CASE new->>'status'
            WHEN 'blocked' THEN new ? 'blockedAt'
            -- "Accepted" needs proof that the other person asked.
            WHEN 'accepted' THEN EXISTS (
              SELECT 1 FROM docs r WHERE r.coll = 'contactRequests' AND r.id = d->>'sourceRequestId'
                AND r.data->>'fromUserId' = other AND r.data->>'toUserId' = uid)
            ELSE false END;
  END IF;
  RETURN only_keys(old, new, 'status', 'blockedAt', 'blockedByUserId', 'lastInteractionAt', 'metadata')
    AND new->>'status' IN ('accepted', 'blocked')
    AND (new->>'status' = old->>'status' OR new->>'status' = 'blocked');
END $$;

-- contactRequests and userInvitations.
CREATE FUNCTION sv.check_request(uid TEXT, email TEXT, c TEXT, old JSONB, new JSONB) RETURNS BOOLEAN LANGUAGE plpgsql STABLE AS $$
DECLARE fixed TEXT[] := ARRAY['fromUserId', 'toUserId', 'toEmail', 'acceptedByUserId', 'acceptedAt', 'respondedAt'];
BEGIN
  IF c = 'contactRequests' THEN fixed := fixed || 'fromUserEmail'::text; END IF;
  IF new IS NULL THEN RETURN old->>'fromUserId' = uid; END IF;
  IF old IS NULL THEN
    RETURN new->>'fromUserId' = uid
      AND coalesce(new->>'status', 'pending') NOT IN ('accepted', 'declined')
      AND NOT new ?| ARRAY['acceptedByUserId', 'acceptedAt', 'respondedAt'];
  END IF;
  RETURN
    -- The sender can edit or cancel, never accept or re-address.
    (old->>'fromUserId' = uid AND NOT changed(old, new) && fixed
      AND (new->>'status' IS NOT DISTINCT FROM old->>'status'
           OR coalesce(new->>'status', '') NOT IN ('accepted', 'declined')))
    OR (c = 'contactRequests' AND old->>'toUserId' = uid AND only_keys(old, new, 'status', 'respondedAt')
        AND new->>'status' IN ('accepted', 'declined'))
    OR (email <> '' AND lower(old->>'toEmail') = lower(email)
        AND only_keys(old, new, 'status', 'acceptedAt', 'acceptedByUserId')
        AND new->>'status' = 'accepted' AND new->>'acceptedByUserId' = uid);
END $$;

CREATE FUNCTION sv.check_template(uid TEXT, old JSONB, new JSONB) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN old IS NOT NULL THEN old->>'author' = uid
    ELSE new->>'author' = uid
      AND jsonb_typeof(new->'isPublic') = 'boolean' AND new ?& ARRAY['createdAt', 'updatedAt']
      AND coalesce(new->'isOfficial', 'false') = 'false'
      AND (NOT new ? 'sharedWith' OR (jsonb_typeof(new->'sharedWith') = 'array'
                                      AND jsonb_array_length(new->'sharedWith') <= 100))
      AND ((new->'isEncrypted' = 'true' AND jsonb_typeof(new->'encryptedData') = 'object'
            AND jsonb_typeof(new->'encryptedKeys') = 'object')
        OR (NOT new ? 'isEncrypted' AND new ? 'isOfficial' AND jsonb_typeof(new->'name') = 'string'
            AND jsonb_typeof(new->'schema') = 'object' AND jsonb_typeof(new->'defaultData') = 'object'
            AND jsonb_typeof(new->'usageCount') = 'number'))
  END
$$;

CREATE FUNCTION sv.check_write(uid TEXT, email TEXT, c TEXT, i TEXT, old JSONB, new JSONB)
RETURNS BOOLEAN LANGUAGE plpgsql STABLE AS $$
DECLARE p TEXT[] := string_to_array(c, '/');
  server_only TEXT[] := ARRAY['emailVerified', 'emailVerifiedAt', 'storageUsed', 'firestoreUsed',
                              'storageUpdatedAt', 'firestoreUpdatedAt'];
BEGIN
  IF uid IS NULL OR uid = '' THEN RETURN false; END IF;
  RETURN coalesce(CASE
    WHEN c = 'files' THEN check_file(uid, old, new)
    WHEN c = 'folders' THEN check_folder(uid, old, new)
    WHEN cardinality(p) = 3 AND p[1] = 'files' AND p[3] = 'messages'
      THEN check_message(uid, doc('files', p[2]), old, new)
    WHEN c = 'users' THEN i = uid AND new IS NOT NULL
      AND CASE WHEN old IS NULL THEN NOT new ?| server_only
          -- Losing publicKey would make everything encrypted to it unreadable.
          ELSE NOT changed(old, new) && server_only AND (NOT old ? 'publicKey' OR new ? 'publicKey') END
    WHEN cardinality(p) = 3 AND p[1] = 'users' AND p[3] IN ('private', 'hardwareKeys') THEN p[2] = uid
    WHEN cardinality(p) = 3 AND p[1] = 'users' AND p[3] = 'fcmTokens'
      THEN p[2] = uid AND (old IS NOT NULL OR new ?& ARRAY['token', 'createdAt'])
    WHEN c = 'groups' THEN CASE WHEN old IS NOT NULL THEN old->>'owner' = uid
      ELSE new->>'owner' = uid AND new ?& ARRAY['name', 'members', 'createdAt', 'updatedAt']
        AND CASE WHEN new->'isEncrypted' = 'true' THEN obj(new->'memberKeys') ? uid
            ELSE has(new->'members', uid) AND jsonb_array_length(new->'members') <= 50 END END
    WHEN c = 'sharingHistory' THEN CASE WHEN old IS NOT NULL THEN old->>'owner' = uid
      ELSE new->>'owner' = uid AND jsonb_typeof(new->'sharedWith') = 'string' AND new ? 'sharedAt'
        AND new->>'type' IN ('user', 'group') END
    WHEN c = 'formTemplates' THEN check_template(uid, old, new)
    WHEN c = 'customTemplates' THEN CASE WHEN old IS NOT NULL THEN old->>'userId' = uid
      ELSE new->>'userId' = uid AND new ?& ARRAY['created', 'modified']
        AND jsonb_typeof(new->'templateId') = 'string' AND jsonb_typeof(new->'name') = 'string'
        AND new->'isCustom' = 'true' AND jsonb_typeof(new->'schema') = 'object'
        AND (NOT new ? 'isPublic' OR jsonb_typeof(new->'isPublic') = 'boolean')
        AND coalesce(new->'isOfficial', 'false') = 'false' END
    -- Only the server creates notifications.
    WHEN c = 'notifications' THEN old IS NOT NULL AND new IS NOT NULL AND old->>'recipientId' = uid
      AND only_keys(old, new, 'isRead', 'readAt') AND new->'isRead' = 'true'
    WHEN c = 'contacts' THEN check_contact(uid, i, old, new)
    WHEN c IN ('contactRequests', 'userInvitations') THEN check_request(uid, email, c, old, new)
    WHEN c = 'contactSettings' THEN i = uid
    WHEN c = 'activeChatSessions' THEN coalesce(old->>'userId', uid) = uid AND (new IS NULL OR new->>'userId' = uid)
    ELSE false
  END, false);
END $$;

-- ============================================================================
-- STORING, AND TELLING EVERYONE CONCERNED
-- ============================================================================

CREATE FUNCTION sv.touch(users TEXT[], c TEXT, i TEXT, is_gone BOOLEAN) RETURNS void LANGUAGE sql AS $$
  INSERT INTO touched SELECT txid_current(), u, c, i, is_gone FROM unnest(users) u
  ON CONFLICT (tx, user_id, coll, id) DO UPDATE SET gone = EXCLUDED.gone
$$;

-- Number this transaction's changes. People are taken in a fixed order, so two
-- transactions touching the same people cannot deadlock here.
CREATE FUNCTION sv.publish() RETURNS void LANGUAGE plpgsql AS $$
DECLARE u TEXT; n BIGINT; last BIGINT;
BEGIN
  FOR u, n IN SELECT user_id, count(*) FROM touched WHERE tx = txid_current() GROUP BY user_id ORDER BY user_id COLLATE "C" LOOP
    INSERT INTO vault_cursors AS k (user_id, seq) VALUES (u, n)
      ON CONFLICT (user_id) DO UPDATE SET seq = k.seq + n RETURNING seq INTO last;
    INSERT INTO feed (user_id, coll, id, seq, gone)
      SELECT u, coll, id, last - n + row_number() OVER (ORDER BY coll, id), gone
      FROM touched WHERE tx = txid_current() AND user_id = u
      ON CONFLICT (user_id, coll, id) DO UPDATE SET seq = EXCLUDED.seq, gone = EXCLUDED.gone;
  END LOOP;
  DELETE FROM touched WHERE tx = txid_current();
END $$;

-- Save (or delete, when new is NULL) without any access check.
CREATE FUNCTION sv.put(c TEXT, i TEXT, new JSONB) RETURNS void LANGUAGE plpgsql AS $$
DECLARE old JSONB := doc(c, i); was TEXT[] := '{}'; now_ TEXT[] := '{}'; m TEXT; msgs TEXT := 'files/' || i || '/messages';
BEGIN
  IF old IS NOT NULL THEN was := readers(c, i, old); END IF;
  IF new IS NULL THEN
    DELETE FROM docs WHERE coll = c AND id = i;
  ELSE
    IF length(new::text) > 1048576 THEN PERFORM fail('invalid-argument'); END IF;
    INSERT INTO docs (coll, id, data) VALUES (c, i, new)
      ON CONFLICT (coll, id) DO UPDATE SET data = EXCLUDED.data, updated_at = now();
    now_ := readers(c, i, new);
  END IF;
  PERFORM touch(now_, c, i, false);
  PERFORM touch(ARRAY(SELECT unnest(was) EXCEPT SELECT unnest(now_)), c, i, true);

  -- A chat's messages follow its participants, and go when it goes.
  IF c = 'files' AND coalesce(old, new)->>'fileType' = 'chat' AND old IS NOT NULL
     AND old->'participants' IS DISTINCT FROM new->'participants' THEN
    was := list(old->'participants');
    now_ := list(new->'participants');
    FOR m IN SELECT id FROM docs WHERE coll = msgs LOOP
      PERFORM touch(ARRAY(SELECT unnest(now_) EXCEPT SELECT unnest(was)), msgs, m, false);
      PERFORM touch(ARRAY(SELECT unnest(was) EXCEPT SELECT unnest(now_)), msgs, m, true);
    END LOOP;
    IF new IS NULL THEN DELETE FROM docs WHERE coll = msgs; END IF;
  END IF;
END $$;

-- ============================================================================
-- NOTIFICATIONS, MAIL AND PUSH
-- ============================================================================

CREATE FUNCTION sv.within_limit(k TEXT, max_uses INT, per INTERVAL) RETURNS BOOLEAN LANGUAGE sql AS $$
  INSERT INTO rate_limits AS r VALUES (k, now(), 1)
  ON CONFLICT (key) DO UPDATE SET
    started_at = CASE WHEN r.started_at < now() - per THEN now() ELSE r.started_at END,
    used = CASE WHEN r.started_at < now() - per THEN 1 ELSE r.used + 1 END
  RETURNING used <= max_uses
$$;

CREATE FUNCTION sv.lang(uid TEXT) RETURNS TEXT LANGUAGE sql STABLE AS $$
  SELECT coalesce(doc('users', uid)->>'language', 'en')
$$;

CREATE FUNCTION sv.name_of(uid TEXT) RETURNS TEXT LANGUAGE sql STABLE AS $$
  SELECT coalesce(nullif(doc('users', uid)->>'displayName', ''), nullif(auth_email(uid), ''), 'A SeraVault user')
$$;

CREATE FUNCTION sv.say(language TEXT, k TEXT, sender TEXT, msg TEXT DEFAULT '') RETURNS TEXT LANGUAGE sql STABLE AS $$
  SELECT replace(replace(coalesce((SELECT value FROM texts WHERE lang = language AND key = k),
                                  (SELECT value FROM texts WHERE lang = 'en' AND key = k), k),
                         '{{message}}', msg), '{{senderName}}', sender)
$$;

-- Exactly one bare address: a list would mail everyone on it.
CREATE FUNCTION sv.is_address(addr TEXT) RETURNS BOOLEAN LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(length(addr) <= 254
    AND addr ~ '^[^\s@,;:<>()\[\]"\\]+@[^\s@,;:<>()\[\]"\\]+\.[^\s@,;:<>()\[\]"\\]+$', false)
$$;

CREATE FUNCTION sv.send_mail(addr TEXT, template TEXT, language TEXT, vars JSONB) RETURNS void LANGUAGE sql AS $$
  INSERT INTO outgoing (kind, recipient, payload)
  SELECT 'mail', addr, jsonb_build_object('template', template, 'language', language, 'vars', vars)
  WHERE is_address(addr)
$$;

CREATE FUNCTION sv.notify_user(recipient TEXT, sender TEXT, kind TEXT, title_key TEXT, body_key TEXT,
                               url TEXT, extra JSONB, msg TEXT DEFAULT '', push BOOLEAN DEFAULT true)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE nid TEXT := gen_random_uuid()::text; who TEXT := name_of(sender);
  title TEXT := say(lang(recipient), title_key, who); body TEXT := say(lang(recipient), body_key, who, msg);
BEGIN
  PERFORM put('notifications', nid, jsonb_build_object(
    'recipientId', recipient, 'senderId', sender, 'senderDisplayName', who, 'type', kind,
    'title', title, 'message', body, 'isRead', false, 'createdAt', ts()) || extra);
  IF push AND EXISTS (SELECT 1 FROM docs WHERE coll = 'users/' || recipient || '/fcmTokens') THEN
    INSERT INTO outgoing (kind, recipient, payload) VALUES ('push', recipient,
      jsonb_build_object('title', title, 'body', body, 'type', kind, 'url', url, 'senderId', sender,
                         'senderName', who, 'notificationId', nid) || (extra - 'metadata'));
  END IF;
END $$;

CREATE FUNCTION sv.contact_id(a TEXT, b TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN a COLLATE "C" < b COLLATE "C" THEN a || '_' || b ELSE b || '_' || a END
$$;

CREATE FUNCTION sv.after_file(actor TEXT, i TEXT, old JSONB, new JSONB) RETURNS void LANGUAGE plpgsql AS $$
DECLARE u TEXT; s JSONB; extra JSONB := jsonb_build_object('fileId', i);
  shared BOOLEAN := old->'sharedWith' IS DISTINCT FROM new->'sharedWith';
BEGIN
  IF shared THEN
    FOR u IN SELECT unnest(list(new->'sharedWith')) EXCEPT SELECT unnest(list(old->'sharedWith')) LOOP
      CONTINUE WHEN u = actor OR u = new->>'owner' OR doc('users', u) IS NULL;
      PERFORM notify_user(u, actor, 'file_shared', 'fileShared.title', 'fileShared.message', '/?file=' || i, extra);
      s := obj(doc('contactSettings', u));
      IF coalesce(doc('contacts', contact_id(actor, u))->>'status', '') <> 'accepted'
         AND coalesce(s->'notifyOnFileShareFromUnknown', 'true') <> 'false'
         AND coalesce(s->'blockUnknownUsers', 'false') <> 'true' THEN
        PERFORM notify_user(u, actor, 'file_share_request', 'fileShareRequest.title', 'fileShareRequest.message',
          '/?file=' || i, extra || '{"metadata": {"action": "file_share_request_unknown", "requiresApproval": true}}', '', false);
      END IF;
    END LOOP;
  ELSIF old->'storagePath' IS DISTINCT FROM new->'storagePath' OR old->'size' IS DISTINCT FROM new->'size' THEN
    FOR u IN SELECT DISTINCT unnest(list(new->'sharedWith') || (new->>'owner')) LOOP
      CONTINUE WHEN u = actor OR doc('users', u) IS NULL;
      PERFORM notify_user(u, actor, 'file_modified', 'fileModified.title', 'fileModified.message', '/?file=' || i, extra);
    END LOOP;
  END IF;
END $$;

CREATE FUNCTION sv.after_request(i TEXT, old JSONB, new JSONB) RETURNS void LANGUAGE plpgsql AS $$
DECLARE sender TEXT := new->>'fromUserId'; target TEXT := new->>'toUserId'; msg TEXT := coalesce(new->>'message', '');
  extra JSONB := jsonb_build_object('contactRequestId', i); vars JSONB;
BEGIN
  IF old IS NOT NULL THEN
    -- acceptInvitation (which sets acceptedByUserId) sends its own notifications.
    IF old->>'status' = 'pending' AND new->>'status' = 'accepted' AND target IS NOT NULL AND new->>'acceptedByUserId' IS NULL THEN
      PERFORM notify_user(sender, target, 'contact_accepted', 'contactAccepted.title', 'contactAccepted.message', '/contacts?tab=requests', extra);
    END IF;
    RETURN;
  END IF;

  -- Name and address come from the account: the request's own were typed by the sender.
  vars := jsonb_build_object('fromUserDisplayName', name_of(sender), 'fromUserEmail', auth_email(sender),
                             'message', msg, 'requestId', i);
  IF target IS NULL THEN
    IF within_limit('invite_' || sender, 20, '24 hours') THEN
      PERFORM send_mail(new->>'toEmail', 'invitation-email', lang(sender), vars);
    END IF;
    RETURN;
  END IF;
  IF doc('contacts', contact_id(sender, target))->>'status' = 'blocked'
     OR obj(doc('contactSettings', target))->'notifyOnContactRequest' = 'false' THEN RETURN; END IF;
  PERFORM notify_user(target, sender, 'contact_request', 'contactRequest.title',
    CASE WHEN msg = '' THEN 'contactRequest.messageWithoutText' ELSE 'contactRequest.messageWithText' END,
    '/contacts?tab=requests', extra, msg);
  IF auth_email(target) <> '' AND within_limit('contactreq_' || sender, 20, '24 hours') THEN
    PERFORM send_mail(auth_email(target), 'contact-request-email', lang(target), vars);
  END IF;
END $$;

CREATE FUNCTION sv.after_message(chat_id TEXT, i TEXT, new JSONB) RETURNS void LANGUAGE plpgsql AS $$
DECLARE chat JSONB := doc('files', chat_id); u TEXT; n TEXT; sender TEXT := new->>'senderId';
  form TEXT := CASE WHEN chat->>'type' = 'group' THEN 'group' ELSE 'individual' END;
BEGIN
  FOR u IN SELECT unnest(list(chat->'participants')) LOOP
    CONTINUE WHEN u = sender OR doc('users', u) IS NULL OR EXISTS (
      SELECT 1 FROM docs WHERE coll = 'activeChatSessions' AND data->>'chatId' = chat_id
        AND data->>'userId' = u AND updated_at > now() - interval '5 minutes');
    -- One unread notification per chat.
    FOR n IN SELECT id FROM docs WHERE coll = 'notifications' AND data->>'recipientId' = u
        AND data->>'conversationId' = chat_id AND data->'isRead' = 'false' LOOP
      PERFORM put('notifications', n, NULL);
    END LOOP;
    PERFORM notify_user(u, sender, 'chat_message', 'chatMessage.' || form || 'Title', 'chatMessage.' || form || 'Message',
      '/?chat=' || chat_id, jsonb_build_object('conversationId', chat_id, 'messageId', i));
  END LOOP;
END $$;

CREATE FUNCTION sv.update_usage(uid TEXT) RETURNS void LANGUAGE plpgsql AS $$
DECLARE u JSONB := doc('users', uid); used BIGINT;
BEGIN
  IF u IS NULL THEN RETURN; END IF;
  SELECT coalesce(sum((metadata->>'size')::bigint), 0) INTO used
    FROM storage.objects WHERE bucket_id = 'files' AND name LIKE uid || '/%';
  IF u->'storageUsed' IS DISTINCT FROM to_jsonb(used) THEN
    PERFORM put('users', uid, u || jsonb_build_object('storageUsed', used, 'storageUpdatedAt', ts()));
  END IF;
END $$;

-- ============================================================================
-- APPLYING WRITES
-- ============================================================================

-- Objects in the "files" bucket are named "<owner uid>/<random id>"; documents
-- call them "files/<owner uid>/<random id>". You can read your own, and those of
-- files and chat messages you can see.
CREATE FUNCTION sv.can_read_blob(uid TEXT, path TEXT) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT coalesce(uid <> '' AND (path LIKE 'files/' || uid || '/%'
    OR EXISTS (SELECT 1 FROM docs WHERE coll = 'files' AND data->>'storagePath' = path AND data->>'storagePath' <> ''
                 AND uid = ANY (readers(coll, id, data)))
    OR EXISTS (SELECT 1 FROM docs WHERE data ? 'fileMetadata' AND data#>>'{fileMetadata,storagePath}' = path
                 AND coll LIKE 'files/%/messages' AND uid = ANY (readers(coll, id, data)))), false)
$$;

CREATE FUNCTION sv.apply_as(uid TEXT, email TEXT, ops JSONB) RETURNS void LANGUAGE plpgsql AS $$
DECLARE op JSONB; c TEXT; i TEXT; old JSONB; new JSONB; k TEXT; v JSONB; blob TEXT;
BEGIN
  IF jsonb_typeof(ops) <> 'array' OR jsonb_array_length(ops) > 500 THEN PERFORM fail('invalid-argument'); END IF;
  PERFORM 1 FROM docs d JOIN jsonb_array_elements(ops) o ON d.coll = o->>'coll' AND d.id = o->>'id'
    ORDER BY d.coll, d.id FOR UPDATE OF d;

  FOR op IN SELECT * FROM jsonb_array_elements(ops) LOOP
    c := op->>'coll'; i := op->>'id'; new := NULL;
    IF c IS NULL OR coalesce(i, '') = '' OR length(i) > 1500 THEN PERFORM fail('invalid-argument'); END IF;
    old := doc(c, i);
    CASE op->>'op'
      WHEN 'delete' THEN CONTINUE WHEN old IS NULL;
      WHEN 'set'    THEN new := resolve('{}', obj(op->'data'), false);
      WHEN 'merge'  THEN new := resolve(coalesce(old, '{}'), obj(op->'data'), true);
      WHEN 'update' THEN
        IF old IS NULL THEN PERFORM fail('not-found', 404); END IF;
        new := old;
        FOR k, v IN SELECT * FROM jsonb_each(obj(op->'data')) LOOP
          new := set_path(new, string_to_array(k, '.'), v);
        END LOOP;
      ELSE PERFORM fail('invalid-argument');
    END CASE;

    IF NOT check_write(uid, email, c, i, old, new) THEN PERFORM fail('permission-denied', 403); END IF;
    -- Seeing a document lets you read its stored file, so a document may only
    -- name a stored file its writer can already read.
    blob := CASE WHEN c = 'files' THEN new->>'storagePath'
                 WHEN c LIKE 'files/%/messages' THEN new#>>'{fileMetadata,storagePath}' END;
    IF blob <> '' AND blob IS DISTINCT FROM coalesce(old->>'storagePath', old#>>'{fileMetadata,storagePath}')
       AND NOT can_read_blob(uid, blob) THEN PERFORM fail('permission-denied', 403); END IF;
    IF c = 'contactRequests' AND old IS NULL THEN
      new := new || jsonb_build_object('fromUserEmail', auth_email(uid), 'expiresAt', ts(now() + interval '30 days'));
    END IF;
    PERFORM put(c, i, new);

    IF c = 'files' THEN
      IF old IS NOT NULL AND new IS NOT NULL THEN PERFORM after_file(uid, i, old, new); END IF;
      IF old->'storagePath' IS DISTINCT FROM new->'storagePath' THEN
        PERFORM update_usage(coalesce(new, old)->>'owner');
      END IF;
    ELSIF c = 'contactRequests' AND new IS NOT NULL THEN
      PERFORM after_request(i, old, new);
    ELSIF c LIKE 'files/%/messages' AND old IS NULL THEN
      PERFORM after_message(split_part(c, '/', 2), i, new);
    END IF;
  END LOOP;
END $$;

-- ============================================================================
-- WHAT CLIENTS CAN CALL
-- ============================================================================

CREATE FUNCTION sv.me() RETURNS TEXT LANGUAGE plpgsql STABLE AS $$
BEGIN
  -- A token outlives its account by up to an hour.
  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = auth.uid()) THEN PERFORM fail('unauthenticated', 401); END IF;
  RETURN auth.uid()::text;
END $$;

CREATE FUNCTION public.vault_apply(p_ops JSONB, p_batch UUID) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = sv, public, pg_temp AS $$
DECLARE uid TEXT := me();
BEGIN
  INSERT INTO batches (user_id, id) VALUES (uid, p_batch) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM apply_as(uid, auth_email(uid), p_ops);
  PERFORM publish();
END $$;

CREATE FUNCTION public.vault_pull(p_since BIGINT DEFAULT 0, p_limit INT DEFAULT 300) RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = sv, public, pg_temp AS $$
DECLARE uid TEXT := me(); n INT := least(greatest(p_limit, 1), 500);
BEGIN
  -- A device that is ahead of the server: a backup was restored. Start over.
  IF p_since > coalesce((SELECT seq FROM vault_cursors WHERE user_id = uid), 0) THEN
    RETURN vault_pull(0, p_limit) || '{"reset": true}';
  END IF;
  RETURN (
    WITH page AS (
      SELECT f.* FROM feed f WHERE f.user_id = uid AND f.seq > p_since AND (p_since > 0 OR NOT f.gone)
      ORDER BY f.seq LIMIT n
    )
    SELECT jsonb_build_object(
      'changes', coalesce(jsonb_agg(jsonb_build_object('coll', p.coll, 'id', p.id, 'data',
        CASE WHEN p.gone OR NOT uid = ANY (readers(d.coll, d.id, d.data)) THEN NULL ELSE d.data END) ORDER BY p.seq), '[]'),
      'cursor', coalesce(max(p.seq), p_since),
      'more', count(*) = n)
    FROM page p LEFT JOIN docs d ON d.coll = p.coll AND d.id = p.id);
END $$;

-- NULL for "missing" and "not yours" alike, so ids cannot be probed.
CREATE FUNCTION public.vault_get(p_coll TEXT, p_id TEXT) RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = sv, public, pg_temp AS $$
  SELECT data FROM docs WHERE coll = p_coll AND id = p_id AND can_get(me(), coll, id, data)
$$;

-- The address comes from the account, never the profile: people write their own profile.
CREATE FUNCTION public.vault_lookup_user(p_email TEXT DEFAULT NULL, p_uid TEXT DEFAULT NULL) RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = sv, public, pg_temp AS $$
DECLARE uid TEXT; d JSONB;
BEGIN
  PERFORM me();
  uid := CASE WHEN p_email IS NOT NULL THEN uid_by_email(trim(p_email)) ELSE p_uid END;
  d := doc('users', uid);
  IF d IS NULL THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('uid', uid, 'email', auth_email(uid),
    'displayName', coalesce(d->>'displayName', ''), 'publicKey', d->'publicKey');
END $$;

CREATE FUNCTION public.vault_accept_invitation(p_id TEXT) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = sv, public, pg_temp AS $$
DECLARE uid TEXT := me(); r JSONB; inviter TEXT; a TEXT; b TEXT; extra JSONB := jsonb_build_object('invitationId', p_id);
BEGIN
  SELECT data INTO r FROM docs WHERE coll = 'contactRequests' AND id = p_id FOR UPDATE;
  IF r IS NULL THEN PERFORM fail('not-found', 404); END IF;
  inviter := r->>'fromUserId';
  IF inviter = uid THEN PERFORM fail('invalid-argument'); END IF;
  -- Only the person it is addressed to.
  IF NOT coalesce(r->>'toUserId' = uid, false)
     AND NOT coalesce(auth_email(uid) <> '' AND lower(r->>'toEmail') = auth_email(uid), false) THEN
    PERFORM fail('permission-denied', 403);
  END IF;
  IF r->>'status' <> 'pending' OR (r#>>'{expiresAt,$ts}')::timestamptz < now()
     OR doc('contacts', contact_id(inviter, uid))->>'status' = 'blocked' THEN
    PERFORM fail('failed-precondition');
  END IF;
  a := split_part(contact_id(inviter, uid), '_', 1);
  b := split_part(contact_id(inviter, uid), '_', 2);
  PERFORM put('contactRequests', p_id, r || jsonb_build_object('status', 'accepted', 'acceptedAt', ts(), 'acceptedByUserId', uid));
  PERFORM put('contacts', contact_id(inviter, uid), jsonb_build_object(
    'userId1', a, 'userId2', b, 'user1Email', auth_email(a), 'user2Email', auth_email(b),
    'user1DisplayName', name_of(a), 'user2DisplayName', name_of(b), 'status', 'accepted',
    'initiatorUserId', inviter, 'createdAt', ts(), 'acceptedAt', ts(), 'lastInteractionAt', ts(),
    'metadata', jsonb_build_object('source', 'invitation', 'invitationId', p_id, 'autoAccepted', true)));
  PERFORM notify_user(inviter, uid, 'contact_accepted', 'invitationAccepted.title', 'invitationAccepted.message', '/contacts', extra);
  PERFORM notify_user(uid, inviter, 'contact_accepted', 'invitationAccepted.title', 'invitationAccepted.message', '/contacts', extra, '', false);
  PERFORM publish();
  RETURN jsonb_build_object('contactId', contact_id(inviter, uid), 'inviterName', name_of(inviter), 'inviteeName', name_of(uid));
END $$;

-- One notification, or all of them when p_id is NULL.
CREATE FUNCTION public.vault_mark_read(p_id TEXT DEFAULT NULL) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = sv, public, pg_temp AS $$
DECLARE uid TEXT := me(); n INT := 0; r RECORD;
BEGIN
  FOR r IN SELECT id, data FROM docs WHERE coll = 'notifications' AND data->>'recipientId' = uid
      AND data->'isRead' = 'false' AND (p_id IS NULL OR id = p_id) ORDER BY id FOR UPDATE LOOP
    PERFORM put('notifications', r.id, r.data || jsonb_build_object('isRead', true, 'readAt', ts()));
    n := n + 1;
  END LOOP;
  PERFORM publish();
  RETURN jsonb_build_object('success', true, 'count', n);
END $$;

CREATE FUNCTION public.vault_send_verification(p_language TEXT DEFAULT 'en') RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = sv, public, pg_temp AS $$
DECLARE uid TEXT := me(); addr TEXT := auth_email(uid);
  t TEXT := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
BEGIN
  IF addr = '' THEN PERFORM fail('failed-precondition'); END IF;
  IF NOT within_limit('verify_' || uid, 5, '1 hour') THEN PERFORM fail('resource-exhausted', 429); END IF;
  UPDATE email_tokens SET used = true WHERE user_id = uid::uuid AND NOT used;  -- only the newest link works
  INSERT INTO email_tokens VALUES (t, uid::uuid, addr, now() + interval '24 hours');
  PERFORM send_mail(addr, 'email-verification', p_language, jsonb_build_object('displayName', name_of(uid), 'token', t));
  RETURN '{"success": true}';
END $$;

-- Supabase Auth would change the address at once, because this app verifies
-- addresses itself. So guard_email blocks that, and changes come through here.
CREATE FUNCTION sv.set_email(p_id UUID, p_email TEXT) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('sv.email_change', 'yes', true);
  UPDATE auth.users SET email = p_email WHERE id = p_id;
  UPDATE auth.identities SET identity_data = identity_data || jsonb_build_object('email', p_email)
    WHERE user_id = p_id AND provider = 'email';
  PERFORM set_config('sv.email_change', '', true);
END $$;

CREATE FUNCTION sv.guard_email() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce(OLD.email, '') <> '' AND lower(NEW.email) IS DISTINCT FROM lower(OLD.email)
     AND coalesce(current_setting('sv.email_change', true), '') <> 'yes' THEN
    RAISE EXCEPTION 'Change the sign-in address with vault_change_email';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER vault_guard_email BEFORE UPDATE OF email ON auth.users
  FOR EACH ROW EXECUTE FUNCTION sv.guard_email();

-- Returns {"error": code} instead of failing: a failure would undo the count of
-- attempts, and so allow guessing the password without limit.
CREATE FUNCTION public.vault_change_email(p_password TEXT, p_email TEXT, p_language TEXT DEFAULT 'en') RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = sv, public, extensions, pg_temp AS $$
DECLARE uid TEXT := me(); addr TEXT := lower(trim(p_email)); hash TEXT;
  t TEXT := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
BEGIN
  IF NOT within_limit('change_email_' || uid, 5, '1 hour') THEN RETURN '{"error": "auth/too-many-requests"}'; END IF;
  SELECT encrypted_password INTO hash FROM auth.users WHERE id = uid::uuid;
  IF coalesce(hash, '') = '' OR crypt(p_password, hash) IS DISTINCT FROM hash THEN RETURN '{"error": "auth/wrong-password"}'; END IF;
  IF NOT is_address(addr) THEN RETURN '{"error": "auth/invalid-email"}'; END IF;
  IF uid_by_email(addr) IS NOT NULL THEN RETURN '{"error": "auth/email-already-in-use"}'; END IF;
  UPDATE email_tokens SET used = true WHERE user_id = uid::uuid AND NOT used;
  INSERT INTO email_tokens VALUES (t, uid::uuid, addr, now() + interval '24 hours');
  PERFORM send_mail(addr, 'email-verification', p_language, jsonb_build_object('displayName', name_of(uid), 'token', t));
  RETURN '{"success": true}';
END $$;

-- Remove a way of signing in: 'password', 'phone', or an OAuth provider's name.
CREATE FUNCTION public.vault_unlink(p_method TEXT) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = sv, public, pg_temp AS $$
DECLARE uid UUID := me()::uuid; u auth.users; others TEXT[]; next_email TEXT;
BEGIN
  SELECT * INTO u FROM auth.users WHERE id = uid FOR UPDATE;
  others := ARRAY(SELECT provider FROM auth.identities WHERE user_id = uid AND provider NOT IN ('email', 'phone'))
    || CASE WHEN coalesce(u.encrypted_password, '') <> '' THEN ARRAY['password'] ELSE '{}'::text[] END
    || CASE WHEN coalesce(u.phone, '') <> '' THEN ARRAY['phone'] ELSE '{}'::text[] END;
  IF NOT p_method = ANY (others) THEN RETURN '{"error": "auth/no-such-provider"}'; END IF;
  others := array_remove(others, p_method);
  IF cardinality(others) = 0 THEN RETURN '{"error": "app/last-method"}'; END IF;

  -- Every account keeps a sign-in address: it is how people are found, invited and notified.
  next_email := CASE WHEN 'password' = ANY (others) THEN u.email ELSE
    (SELECT i.identity_data->>'email' FROM auth.identities i WHERE i.user_id = uid AND i.provider = ANY (others)
       AND i.identity_data->>'email' <> '' ORDER BY lower(i.identity_data->>'email') = lower(u.email) DESC LIMIT 1) END;
  IF coalesce(u.email, '') <> '' AND coalesce(next_email, '') = '' THEN RETURN '{"error": "app/last-email"}'; END IF;
  IF lower(next_email) <> lower(u.email) THEN
    IF uid_by_email(next_email) IS NOT NULL THEN RETURN '{"error": "auth/email-already-in-use"}'; END IF;
    PERFORM set_email(uid, lower(next_email));
  END IF;

  IF p_method = 'password' THEN
    UPDATE auth.users SET encrypted_password = '' WHERE id = uid;
    DELETE FROM auth.identities WHERE user_id = uid AND provider = 'email';
  ELSIF p_method = 'phone' THEN
    UPDATE auth.users SET phone = NULL, phone_confirmed_at = NULL WHERE id = uid;
    DELETE FROM auth.identities WHERE user_id = uid AND provider = 'phone';
  ELSE
    DELETE FROM auth.identities WHERE user_id = uid AND provider = p_method;
  END IF;
  RETURN '{"success": true}';
END $$;

-- Supabase Auth does not tell the app whether an account has a password.
CREATE FUNCTION public.vault_has_password() RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = sv, public, pg_temp AS $$
  SELECT coalesce(encrypted_password, '') <> '' FROM auth.users WHERE id = me()::uuid
$$;

CREATE FUNCTION public.vault_storage_used() RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = sv, public, pg_temp AS $$
DECLARE uid TEXT := me();
BEGIN
  PERFORM update_usage(uid);
  PERFORM publish();
  RETURN coalesce(doc('users', uid)->'storageUsed', '0');
END $$;

-- The link may be opened on another device, so this needs no sign-in.
CREATE FUNCTION public.vault_verify_email(p_token TEXT) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = sv, public, pg_temp AS $$
DECLARE t email_tokens; u JSONB;
BEGIN
  SELECT * INTO t FROM email_tokens WHERE token = p_token FOR UPDATE;
  IF NOT FOUND THEN PERFORM fail('not-found', 404); END IF;
  IF t.used THEN PERFORM fail('already-exists', 409); END IF;
  IF t.expires_at < now() THEN PERFORM fail('deadline-exceeded', 410); END IF;
  UPDATE email_tokens SET used = true WHERE user_id = t.user_id AND NOT used;
  IF auth_email(t.user_id::text) <> t.email THEN  -- a change of address, see vault_change_email
    IF uid_by_email(t.email) IS NOT NULL THEN PERFORM fail('already-exists', 409); END IF;
    PERFORM set_email(t.user_id, t.email);
  END IF;
  UPDATE auth.users SET raw_app_meta_data = coalesce(raw_app_meta_data, '{}') || jsonb_build_object('verified_email', t.email)
    WHERE id = t.user_id;
  u := doc('users', t.user_id::text);
  IF u IS NOT NULL THEN
    PERFORM put('users', t.user_id::text, u || jsonb_build_object('email', t.email, 'emailVerified', true, 'emailVerifiedAt', ts()));
    PERFORM publish();
  END IF;
  RETURN jsonb_build_object('success', true, 'userId', t.user_id);
END $$;

CREATE FUNCTION public.vault_support_email(p_subject TEXT, p_message TEXT, p_name TEXT DEFAULT NULL) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = sv, public, pg_temp AS $$
DECLARE uid TEXT := me();
BEGIN
  IF coalesce(p_subject, '') = '' OR coalesce(p_message, '') = '' OR length(p_subject) > 300
     OR length(p_message) > 20000 OR length(p_name) > 200 THEN PERFORM fail('invalid-argument'); END IF;
  IF NOT within_limit('support_' || uid, 5, '1 hour') THEN PERFORM fail('resource-exhausted', 429); END IF;
  -- The worker sends it to SUPPORT_EMAIL and a confirmation to the account's address.
  INSERT INTO outgoing (kind, recipient, payload) VALUES ('mail', 'support', jsonb_build_object('template', 'support',
    'vars', jsonb_build_object('subject', p_subject, 'message', p_message, 'userId', uid,
                               'displayName', coalesce(nullif(p_name, ''), name_of(uid)), 'email', auth_email(uid))));
  RETURN '{"success": true}';
END $$;

-- The app first deletes the account's stored files through the Storage API
-- (SQL cannot remove the actual files), so refuse while any are left.
CREATE FUNCTION public.vault_delete_account() RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = sv, public, pg_temp AS $$
DECLARE uid TEXT := me(); addr TEXT := auth_email(uid); r RECORD; d JSONB;
BEGIN
  IF EXISTS (SELECT 1 FROM storage.objects WHERE bucket_id = 'files' AND name LIKE uid || '/%') THEN
    PERFORM fail('failed-precondition');
  END IF;
  -- Leave everything that belongs to someone else.
  FOR r IN SELECT coll, id, data FROM docs
      WHERE coll IN ('files', 'folders') AND data->'sharedWith' ? uid AND data->>'owner' <> uid ORDER BY coll, id FOR UPDATE LOOP
    d := r.data || jsonb_build_object('sharedWith', (r.data->'sharedWith') - uid, 'encryptedKeys', obj(r.data->'encryptedKeys') - uid);
    IF has(d->'participants', uid) THEN d := d || jsonb_build_object('participants', (d->'participants') - uid); END IF;
    PERFORM put(r.coll, r.id, d);
  END LOOP;
  FOR r IN SELECT coll, id FROM docs WHERE
      (coll IN ('files', 'folders', 'groups', 'sharingHistory') AND data->>'owner' = uid)
      OR (coll = 'formTemplates' AND data->>'author' = uid)
      OR (coll IN ('customTemplates', 'activeChatSessions') AND data->>'userId' = uid)
      OR (coll = 'notifications' AND data->>'recipientId' = uid)
      OR (coll = 'contacts' AND uid IN (data->>'userId1', data->>'userId2'))
      OR (coll IN ('contactRequests', 'userInvitations')
          AND (uid IN (data->>'fromUserId', data->>'toUserId') OR (addr <> '' AND lower(data->>'toEmail') = addr)))
      OR (coll IN ('users', 'contactSettings') AND id = uid)
      OR coll LIKE 'users/' || uid || '/%'
      ORDER BY coll, id LOOP
    PERFORM put(r.coll, r.id, NULL);
  END LOOP;
  DELETE FROM email_tokens WHERE user_id = uid::uuid;
  DELETE FROM outgoing WHERE sent_at IS NULL AND recipient IN (uid, addr);
  PERFORM publish();
  DELETE FROM feed WHERE user_id = uid;
  DELETE FROM batches WHERE user_id = uid;
  DELETE FROM vault_cursors WHERE user_id = uid;
  DELETE FROM auth.users WHERE id = uid::uuid;
  RETURN '{"success": true}';
END $$;

-- ============================================================================
-- STORED FILES
-- ============================================================================
-- Uploading, replacing and deleting stay owner-only (policies in the first
-- migration). Reading follows sv.can_read_blob.

CREATE FUNCTION public.vault_can_read_blob(p_name TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = sv, public, pg_temp AS $$
  SELECT can_read_blob(auth.uid()::text, 'files/' || p_name)
$$;

DROP POLICY IF EXISTS "Users can read own files" ON storage.objects;
CREATE POLICY "Read own and shared files" ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'files' AND public.vault_can_read_blob(name));

-- ============================================================================
-- INVITATIONS SENT TO AN ADDRESS BEFORE IT HAD AN ACCOUNT
-- ============================================================================

CREATE FUNCTION sv.on_account_email() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = sv, public, pg_temp AS $$
DECLARE r RECORD; uid TEXT := NEW.id::text;
BEGIN
  FOR r IN SELECT coll, id, data FROM docs WHERE coll IN ('contactRequests', 'userInvitations')
      AND lower(data->>'toEmail') IN (lower(NEW.email), CASE WHEN TG_OP = 'UPDATE' THEN lower(OLD.email) END) LOOP
    PERFORM touch(ARRAY[uid], r.coll, r.id, NOT uid = ANY (readers(r.coll, r.id, r.data)));
  END LOOP;
  PERFORM publish();
  RETURN NULL;
END $$;
CREATE TRIGGER vault_account_email AFTER INSERT OR UPDATE OF email ON auth.users
  FOR EACH ROW EXECUTE FUNCTION sv.on_account_email();

-- ============================================================================
-- THE WORKER  (supabase/functions/vault-worker sends mail and push)
-- ============================================================================

CREATE FUNCTION public.vault_worker_take(p_limit INT DEFAULT 20) RETURNS JSONB
LANGUAGE sql SECURITY DEFINER SET search_path = sv, public, pg_temp AS $$
  WITH picked AS (
    SELECT id FROM outgoing WHERE sent_at IS NULL AND attempts < 6
      -- Wait longer after each failure: 1, 4, 9, 16, 25 minutes.
      AND (taken_at IS NULL OR taken_at < now() - make_interval(mins => attempts * attempts))
    ORDER BY id LIMIT p_limit FOR UPDATE SKIP LOCKED
  ), taken AS (
    UPDATE outgoing o SET taken_at = now(), attempts = attempts + 1 FROM picked WHERE o.id = picked.id RETURNING o.*
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'kind', kind, 'recipient', recipient, 'payload', payload,
    'tokens', CASE WHEN kind = 'push' THEN (SELECT jsonb_agg(d.id) FROM docs d WHERE d.coll = 'users/' || recipient || '/fcmTokens') END
  ) ORDER BY id), '[]') FROM taken
$$;

CREATE FUNCTION public.vault_worker_done(p_id BIGINT, p_error TEXT DEFAULT NULL, p_dead_tokens TEXT[] DEFAULT '{}') RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = sv, public, pg_temp AS $$
DECLARE o outgoing; t TEXT;
BEGIN
  UPDATE outgoing SET sent_at = CASE WHEN p_error IS NULL THEN now() END, error = p_error,
    -- A sent message is not kept: it holds addresses and verification links.
    payload = CASE WHEN p_error IS NULL THEN '{}' ELSE payload END
    WHERE id = p_id RETURNING * INTO o;
  FOREACH t IN ARRAY p_dead_tokens LOOP
    PERFORM put('users/' || o.recipient || '/fcmTokens', t, NULL);
  END LOOP;
  PERFORM publish();
END $$;

-- The worker registers itself when it is deployed (see its "setup" request).
CREATE FUNCTION public.vault_worker_configure(p_url TEXT, p_secret TEXT) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = sv, public, pg_temp AS $$
  INSERT INTO settings VALUES ('worker_url', p_url), ('worker_secret', p_secret)
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
$$;

CREATE FUNCTION sv.wake_worker() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = sv, public, pg_temp AS $$
DECLARE url TEXT := (SELECT value FROM settings WHERE key = 'worker_url');
BEGIN
  IF url IS NULL THEN RETURN; END IF;
  PERFORM net.http_post(url := url, body := '{}'::jsonb, headers := jsonb_build_object(
    'Content-Type', 'application/json',
    'x-worker-secret', coalesce((SELECT value FROM settings WHERE key = 'worker_secret'), '')));
EXCEPTION WHEN OTHERS THEN
  -- Never fail someone's save because mail is misconfigured; the timer retries.
  RAISE WARNING 'vault-worker could not be called: %', SQLERRM;
END $$;

CREATE FUNCTION sv.on_outgoing() RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = sv, pg_temp AS $$
BEGIN PERFORM wake_worker(); RETURN NULL; END $$;
CREATE TRIGGER wake_worker AFTER INSERT ON sv.outgoing FOR EACH STATEMENT EXECUTE FUNCTION sv.on_outgoing();

CREATE FUNCTION sv.every_minute() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = sv, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM outgoing WHERE sent_at IS NULL AND attempts < 6) THEN PERFORM wake_worker(); END IF;
  DELETE FROM outgoing WHERE sent_at < now() - interval '7 days';
  DELETE FROM batches WHERE applied_at < now() - interval '90 days';
  DELETE FROM email_tokens WHERE expires_at < now() - interval '7 days';
  DELETE FROM rate_limits WHERE started_at < now() - interval '2 days';
END $$;
SELECT cron.schedule('vault-every-minute', '* * * * *', 'SELECT sv.every_minute()');

-- ============================================================================
-- PERMISSIONS
-- ============================================================================

REVOKE ALL ON ALL TABLES IN SCHEMA sv FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA sv FROM PUBLIC, anon, authenticated;

DO $$ DECLARE f REGPROCEDURE; BEGIN
  FOR f IN SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname LIKE 'vault\_%' LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s', f,
      CASE WHEN f::text LIKE '%vault_worker_%' THEN 'service_role'
           WHEN f::text LIKE '%vault_verify_email%' THEN 'anon, authenticated'
           ELSE 'authenticated' END);
  END LOOP;
END $$;

-- The first version of the schema. users_public in particular showed every
-- account's address to anyone, signed in or not.
REVOKE ALL ON public.users, public.users_public, public.files, public.folders, public.contacts,
  public.contact_requests, public.notifications, public.contact_settings, public.email_verifications
  FROM anon, authenticated;

-- ============================================================================
-- NOTIFICATION TEXTS  (functions/locales, plus German)
-- ============================================================================

INSERT INTO sv.texts (lang, key, value) VALUES
  ('en', 'fileShared.title', 'New file shared with you'),
  ('en', 'fileShared.message', '{{senderName}} shared a file with you'),
  ('en', 'fileModified.title', 'Shared file updated'),
  ('en', 'fileModified.message', '{{senderName}} modified a shared file'),
  ('en', 'contactRequest.title', 'New contact request'),
  ('en', 'contactRequest.messageWithText', '{{senderName}} wants to connect with you: "{{message}}"'),
  ('en', 'contactRequest.messageWithoutText', '{{senderName}} wants to connect with you'),
  ('en', 'contactAccepted.title', 'Contact request accepted'),
  ('en', 'contactAccepted.message', '{{senderName}} accepted your contact request'),
  ('en', 'fileShareRequest.title', 'File sharing request from unknown user'),
  ('en', 'fileShareRequest.message', '{{senderName}} (not in your contacts) wants to share a file with you'),
  ('en', 'chatMessage.groupTitle', 'New message in group chat'),
  ('en', 'chatMessage.groupMessage', '{{senderName}} sent a message'),
  ('en', 'chatMessage.individualTitle', 'New message from {{senderName}}'),
  ('en', 'chatMessage.individualMessage', 'Click to view message'),
  ('en', 'invitationAccepted.title', 'Invitation Accepted'),
  ('en', 'invitationAccepted.message', '{{senderName}} accepted your invitation and is now a contact'),
  ('es', 'fileShared.title', 'Nuevo archivo compartido contigo'),
  ('es', 'fileShared.message', '{{senderName}} compartió un archivo contigo'),
  ('es', 'fileModified.title', 'Archivo compartido actualizado'),
  ('es', 'fileModified.message', '{{senderName}} modificó un archivo compartido'),
  ('es', 'contactRequest.title', 'Nueva solicitud de contacto'),
  ('es', 'contactRequest.messageWithText', '{{senderName}} quiere conectarse contigo: "{{message}}"'),
  ('es', 'contactRequest.messageWithoutText', '{{senderName}} quiere conectarse contigo'),
  ('es', 'contactAccepted.title', 'Solicitud de contacto aceptada'),
  ('es', 'contactAccepted.message', '{{senderName}} aceptó tu solicitud de contacto'),
  ('es', 'fileShareRequest.title', 'Solicitud para compartir archivo de usuario desconocido'),
  ('es', 'fileShareRequest.message', '{{senderName}} (no está en tus contactos) quiere compartir un archivo contigo'),
  ('es', 'chatMessage.groupTitle', 'Nuevo mensaje en chat grupal'),
  ('es', 'chatMessage.groupMessage', '{{senderName}} envió un mensaje'),
  ('es', 'chatMessage.individualTitle', 'Nuevo mensaje de {{senderName}}'),
  ('es', 'chatMessage.individualMessage', 'Haz clic para ver el mensaje'),
  ('es', 'invitationAccepted.title', 'Invitación Aceptada'),
  ('es', 'invitationAccepted.message', '{{senderName}} aceptó tu invitación y ahora es un contacto'),
  ('fr', 'fileShared.title', 'Nouveau fichier partagé avec vous'),
  ('fr', 'fileShared.message', '{{senderName}} a partagé un fichier avec vous'),
  ('fr', 'fileModified.title', 'Fichier partagé mis à jour'),
  ('fr', 'fileModified.message', '{{senderName}} a modifié un fichier partagé'),
  ('fr', 'contactRequest.title', 'Nouvelle demande de contact'),
  ('fr', 'contactRequest.messageWithText', '{{senderName}} souhaite se connecter avec vous : "{{message}}"'),
  ('fr', 'contactRequest.messageWithoutText', '{{senderName}} souhaite se connecter avec vous'),
  ('fr', 'contactAccepted.title', 'Demande de contact acceptée'),
  ('fr', 'contactAccepted.message', '{{senderName}} a accepté votre demande de contact'),
  ('fr', 'fileShareRequest.title', 'Demande de partage de fichier d''un utilisateur inconnu'),
  ('fr', 'fileShareRequest.message', '{{senderName}} (pas dans vos contacts) souhaite partager un fichier avec vous'),
  ('fr', 'chatMessage.groupTitle', 'Nouveau message dans le chat de groupe'),
  ('fr', 'chatMessage.groupMessage', '{{senderName}} a envoyé un message'),
  ('fr', 'chatMessage.individualTitle', 'Nouveau message de {{senderName}}'),
  ('fr', 'chatMessage.individualMessage', 'Cliquez pour voir le message'),
  ('fr', 'invitationAccepted.title', 'Invitation Acceptée'),
  ('fr', 'invitationAccepted.message', '{{senderName}} a accepté votre invitation et est maintenant un contact'),
  ('de', 'fileShared.title', 'Neue Datei mit Ihnen geteilt'),
  ('de', 'fileShared.message', '{{senderName}} hat eine Datei mit Ihnen geteilt'),
  ('de', 'fileModified.title', 'Geteilte Datei aktualisiert'),
  ('de', 'fileModified.message', '{{senderName}} hat eine geteilte Datei geändert'),
  ('de', 'contactRequest.title', 'Neue Kontaktanfrage'),
  ('de', 'contactRequest.messageWithText', '{{senderName}} möchte sich mit Ihnen verbinden: "{{message}}"'),
  ('de', 'contactRequest.messageWithoutText', '{{senderName}} möchte sich mit Ihnen verbinden'),
  ('de', 'contactAccepted.title', 'Kontaktanfrage angenommen'),
  ('de', 'contactAccepted.message', '{{senderName}} hat Ihre Kontaktanfrage angenommen'),
  ('de', 'fileShareRequest.title', 'Dateifreigabe von unbekannter Person'),
  ('de', 'fileShareRequest.message', '{{senderName}} (nicht in Ihren Kontakten) möchte eine Datei mit Ihnen teilen'),
  ('de', 'chatMessage.groupTitle', 'Neue Nachricht im Gruppenchat'),
  ('de', 'chatMessage.groupMessage', '{{senderName}} hat eine Nachricht gesendet'),
  ('de', 'chatMessage.individualTitle', 'Neue Nachricht von {{senderName}}'),
  ('de', 'chatMessage.individualMessage', 'Klicken Sie, um die Nachricht anzuzeigen'),
  ('de', 'invitationAccepted.title', 'Einladung angenommen'),
  ('de', 'invitationAccepted.message', '{{senderName}} hat Ihre Einladung angenommen und ist jetzt ein Kontakt');

RESET search_path;
