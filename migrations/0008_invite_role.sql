-- SLATE-90: an invite carries the role its member joins with. Only the owner sends admin invites.
ALTER TABLE invites ADD COLUMN role TEXT NOT NULL DEFAULT 'member';
