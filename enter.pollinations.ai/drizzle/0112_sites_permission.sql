-- Sites get their own account permission, split from `machines`. Keys that
-- have `machines` could publish sites, so they also get `sites` and keep
-- working. The CASE checks instr() first, so the JSON functions only run on
-- the few keys that mention `machines`, as in 0046 and 0083.
-- Rerunning this file changes nothing.
UPDATE apikey
SET permissions = json_insert(permissions, '$.account[#]', 'sites')
WHERE CASE
    WHEN COALESCE(instr(permissions, '"machines"'), 0) = 0 THEN 0
    WHEN NOT json_valid(permissions) THEN 0
    WHEN json_type(permissions, '$.account') IS NOT 'array' THEN 0
    WHEN EXISTS (
        SELECT 1 FROM json_each(permissions, '$.account') WHERE value = 'sites'
    ) THEN 0
    ELSE EXISTS (
        SELECT 1 FROM json_each(permissions, '$.account')
        WHERE value = 'machines'
    )
END;
