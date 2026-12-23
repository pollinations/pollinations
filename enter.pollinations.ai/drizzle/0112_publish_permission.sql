-- Agents and My Models move from `keys` to their own account permission,
-- `publish`, which also covers sites. Keys with `keys` also get `publish`. Keys
-- with only `machines` don't need it: they keep managing sites. The CASE checks
-- instr() first, so the JSON functions only run on the few keys that mention
-- `keys`, as in 0046 and 0083.
-- Rerunning this file changes nothing.
UPDATE apikey
SET permissions = json_insert(permissions, '$.account[#]', 'publish')
WHERE CASE
    WHEN COALESCE(instr(permissions, '"keys"'), 0) = 0 THEN 0
    WHEN NOT json_valid(permissions) THEN 0
    WHEN json_type(permissions, '$.account') IS NOT 'array' THEN 0
    WHEN EXISTS (
        SELECT 1 FROM json_each(permissions, '$.account')
        WHERE value = 'publish'
    ) THEN 0
    ELSE EXISTS (
        SELECT 1 FROM json_each(permissions, '$.account')
        WHERE value = 'keys'
    )
END;
