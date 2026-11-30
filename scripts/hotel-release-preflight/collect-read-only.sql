-- Run only in the independently verified database context.
-- This script reads migration metadata and system catalogs, never guest/account rows.
-- Suggested psql flags: -X -q -A -t -v ON_ERROR_STOP=1 -f collect-read-only.sql
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '2s';

WITH
ledger AS (
  SELECT migration_name AS name, checksum,
         finished_at AS "finishedAt", rolled_back_at AS "rolledBackAt"
  FROM public."_prisma_migrations"
),
target_tables AS (
  SELECT c.oid, c.relname AS name, c.relkind::text AS kind
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname IN ('HotelSetup', 'HotelSetupCategory', 'HotelSetupRoom', 'HotelSetupActivity', 'OrganizationInvitation', 'Organization', 'DashboardUser')
),
table_columns AS (
  SELECT c.table_name AS "table", c.column_name AS name, c.udt_name AS type,
         c.is_nullable = 'YES' AS nullable, c.character_maximum_length AS "maxLength",
         c.datetime_precision AS precision
  FROM information_schema.columns c
  WHERE c.table_schema = 'public'
    AND (c.table_name IN ('HotelSetup', 'HotelSetupCategory', 'HotelSetupRoom', 'HotelSetupActivity')
      OR c.table_name = 'OrganizationInvitation' AND c.column_name = 'hotelSetupId')
),
hotel_enums AS (
  SELECT t.typname AS name, jsonb_agg(e.enumlabel ORDER BY e.enumsortorder) AS labels
  FROM pg_catalog.pg_type t
  JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
  JOIN pg_catalog.pg_enum e ON e.enumtypid = t.oid
  WHERE n.nspname = 'public' AND t.typname IN ('HotelSetupStatus', 'HotelSetupActivityAction')
  GROUP BY t.typname
),
hotel_fks AS (
  SELECT local_table.relname AS "table", c.conname AS name,
         ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ordinal)
           JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum ORDER BY k.ordinal) AS columns,
         foreign_schema.nspname AS "referencedSchema", foreign_table.relname AS "referencedTable",
         ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ordinal)
           JOIN pg_catalog.pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum ORDER BY k.ordinal) AS "referencedColumns",
         c.confdeltype::text AS "onDelete", c.confupdtype::text AS "onUpdate",
         c.convalidated AS validated, c.condeferrable AS deferrable
  FROM pg_catalog.pg_constraint c
  JOIN pg_catalog.pg_class local_table ON local_table.oid = c.conrelid
  JOIN pg_catalog.pg_namespace local_schema ON local_schema.oid = local_table.relnamespace
  JOIN pg_catalog.pg_class foreign_table ON foreign_table.oid = c.confrelid
  JOIN pg_catalog.pg_namespace foreign_schema ON foreign_schema.oid = foreign_table.relnamespace
  WHERE c.contype = 'f' AND local_schema.nspname = 'public'
    AND (local_table.relname IN ('HotelSetup', 'HotelSetupCategory', 'HotelSetupRoom', 'HotelSetupActivity')
      OR local_table.relname = 'OrganizationInvitation' AND c.conname = 'OrganizationInvitation_organizationId_hotelSetupId_fkey')
),
hotel_indexes AS (
  SELECT t.relname AS "table", c.relname AS name,
         ARRAY(SELECT a.attname FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum, ordinal)
           JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
           WHERE k.ordinal <= i.indnkeyatts ORDER BY k.ordinal) AS columns,
         i.indisunique AS "unique", i.indisvalid AS valid, i.indisready AS ready,
         i.indpred IS NOT NULL AS partial, i.indexprs IS NOT NULL AS expressions
  FROM pg_catalog.pg_index i
  JOIN pg_catalog.pg_class t ON t.oid = i.indrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
  JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
  WHERE n.nspname = 'public'
    AND (t.relname IN ('HotelSetup', 'HotelSetupCategory', 'HotelSetupRoom', 'HotelSetupActivity')
      OR t.relname = 'OrganizationInvitation' AND c.relname = 'OrganizationInvitation_hotelSetupId_createdAt_idx')
)
SELECT jsonb_build_object(
  'formatVersion', 1,
  'capturedAt', transaction_timestamp(),
  'transactionReadOnly', current_setting('transaction_read_only') = 'on',
  'transactionIsolation', current_setting('transaction_isolation'),
  'ledger', COALESCE((SELECT jsonb_agg(to_jsonb(l) ORDER BY l.name, l."finishedAt") FROM ledger l), '[]'::jsonb),
  'tables', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', t.name, 'kind', t.kind) ORDER BY t.name) FROM target_tables t), '[]'::jsonb),
  'columns', COALESCE((SELECT jsonb_agg(to_jsonb(c) ORDER BY c."table", c.name) FROM table_columns c), '[]'::jsonb),
  'enums', COALESCE((SELECT jsonb_agg(to_jsonb(e) ORDER BY e.name) FROM hotel_enums e), '[]'::jsonb),
  'foreignKeys', COALESCE((SELECT jsonb_agg(to_jsonb(f) ORDER BY f."table", f.name) FROM hotel_fks f), '[]'::jsonb),
  'indexes', COALESCE((SELECT jsonb_agg(to_jsonb(i) ORDER BY i."table", i.name) FROM hotel_indexes i), '[]'::jsonb)
);
COMMIT;
