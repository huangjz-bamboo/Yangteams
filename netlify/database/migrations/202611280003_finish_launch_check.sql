-- Remove only the private records created by the launch acceptance test.
DO $$
DECLARE
  batch CONSTANT text := 'qa_c58663460c70452a';
  accounts integer[];
  test_spaces integer[];
  test_channels integer[];
  test_rooms integer[];
  test_posts integer[];
BEGIN
  SELECT array_agg(id) INTO accounts FROM users
    WHERE handle IN (batch||'_a',batch||'_b',batch||'_c') AND name=handle;
  IF accounts IS NULL THEN RETURN; END IF;
  IF cardinality(accounts) <> 3 THEN RAISE EXCEPTION 'Unexpected QA account set'; END IF;

  SELECT array_agg(id) INTO test_spaces FROM spaces WHERE name=batch AND public=0 AND owner=ANY(accounts);
  SELECT array_agg(id) INTO test_channels FROM channels WHERE space=ANY(test_spaces);
  SELECT array_agg(id) INTO test_posts FROM posts WHERE channel=ANY(test_channels) AND user_id=ANY(accounts);
  SELECT array_agg(id) INTO test_rooms FROM rooms r WHERE (r.name=batch OR r.pair IS NOT NULL)
    AND EXISTS (SELECT FROM participants WHERE room=r.id AND user_id=ANY(accounts))
    AND NOT EXISTS (SELECT FROM participants WHERE room=r.id AND NOT(user_id=ANY(accounts)));
  IF cardinality(test_spaces) IS DISTINCT FROM 1 OR cardinality(test_rooms) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Unexpected QA community or chat set';
  END IF;

  DELETE FROM likes WHERE post=ANY(test_posts) AND user_id=ANY(accounts);
  DELETE FROM replies WHERE post=ANY(test_posts) AND user_id=ANY(accounts);
  DELETE FROM posts WHERE id=ANY(test_posts);
  DELETE FROM channels WHERE id=ANY(test_channels);
  DELETE FROM members WHERE space=ANY(test_spaces) AND user_id=ANY(accounts);
  DELETE FROM spaces WHERE id=ANY(test_spaces);
  DELETE FROM messages WHERE room=ANY(test_rooms) AND user_id=ANY(accounts);
  DELETE FROM participants WHERE room=ANY(test_rooms) AND user_id=ANY(accounts);
  DELETE FROM rooms WHERE id=ANY(test_rooms);
  DELETE FROM sessions WHERE user_id=ANY(accounts);
  DELETE FROM users WHERE id=ANY(accounts);
END $$;
