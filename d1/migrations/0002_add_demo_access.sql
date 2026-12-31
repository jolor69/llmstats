-- When the demo closes for signed-in visitors who aren't the admin. No row, or null, means closed.
CREATE TABLE demo_access (
  id INTEGER PRIMARY KEY CHECK (id = 1),  -- single row
  open_until TEXT,                        -- ISO 8601 UTC
  updated_at TEXT NOT NULL
);
