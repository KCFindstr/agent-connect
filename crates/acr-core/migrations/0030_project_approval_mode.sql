ALTER TABLE projects ADD COLUMN default_approval_mode TEXT NULL
    CHECK (default_approval_mode IN ('manual', 'auto_workspace', 'smart', 'full_control'));
