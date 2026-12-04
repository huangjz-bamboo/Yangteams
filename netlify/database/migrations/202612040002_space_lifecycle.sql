-- Track user-dismissed public communities so users can freely curate their sidebar community list.
CREATE TABLE IF NOT EXISTS hidden_spaces(
  user_id INTEGER NOT NULL REFERENCES users,
  space INTEGER NOT NULL REFERENCES spaces,
  PRIMARY KEY(user_id, space)
);
