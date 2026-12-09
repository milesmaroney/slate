-- SLATE-93: who could see a project in its source workspace when it moved out. NULL: it was open; otherwise a JSON
-- array of the user ids added to it (admins and the owner of the source could always see it). Forwarding from its
-- old key never reveals it to anyone else (FM-139).
ALTER TABLE projectMoves ADD COLUMN sourceAccess TEXT;
