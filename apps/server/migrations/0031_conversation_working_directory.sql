-- Preserve the session's actual source directory independently of its title.
ALTER TABLE conversations ADD COLUMN working_directory text;
