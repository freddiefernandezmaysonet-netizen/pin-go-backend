-- Dedicated disposable laboratory only. Never part of production Prisma migrations.
CREATE SCHEMA IF NOT EXISTS hotel_room_access_lab;
CREATE TABLE IF NOT EXISTS hotel_room_access_lab.room (
 id text PRIMARY KEY, organization_id text NOT NULL, hotel_id text NOT NULL,
 category_id text NOT NULL, label text NOT NULL, version integer NOT NULL DEFAULT 0,
 readiness text NOT NULL DEFAULT 'CLEANING' CHECK (readiness IN ('READY','CLEANING')),
 ready_assignment_id text,
 UNIQUE (organization_id,hotel_id,id), UNIQUE (organization_id,hotel_id,label)
);
CREATE TABLE IF NOT EXISTS hotel_room_access_lab.booking (
 id text PRIMARY KEY, organization_id text NOT NULL, hotel_id text NOT NULL,
 reference text NOT NULL, source text NOT NULL CHECK (source='DIRECT_BOOKING'),
 synthetic boolean NOT NULL DEFAULT true CHECK (synthetic),
 version integer NOT NULL DEFAULT 0, status text NOT NULL DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE','CANCELLED')),
 precheckin_complete boolean NOT NULL DEFAULT false, eligible boolean NOT NULL,
 UNIQUE (organization_id,hotel_id,id), UNIQUE(organization_id,hotel_id,reference)
);
CREATE TABLE IF NOT EXISTS hotel_room_access_lab.line (
 id text PRIMARY KEY, organization_id text NOT NULL, hotel_id text NOT NULL, booking_id text NOT NULL,
 category_id text NOT NULL, guest_count integer NOT NULL CHECK (guest_count BETWEEN 1 AND 50),
 starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL CHECK (ends_at > starts_at),
 version integer NOT NULL DEFAULT 0, status text NOT NULL DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE','CANCELLED')),
 UNIQUE(organization_id,hotel_id,id),
 FOREIGN KEY(organization_id,hotel_id,booking_id) REFERENCES hotel_room_access_lab.booking(organization_id,hotel_id,id)
);
CREATE TABLE IF NOT EXISTS hotel_room_access_lab.assignment (
 id text PRIMARY KEY, organization_id text NOT NULL, hotel_id text NOT NULL, line_id text NOT NULL, room_id text NOT NULL,
 generation integer NOT NULL CHECK(generation > 0), state text NOT NULL CHECK(state IN ('ACTIVE','RETIRING','RETIRED')),
 starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL CHECK(ends_at > starts_at),
 UNIQUE(organization_id,hotel_id,id), UNIQUE(line_id,generation),
 FOREIGN KEY(organization_id,hotel_id,line_id) REFERENCES hotel_room_access_lab.line(organization_id,hotel_id,id),
 FOREIGN KEY(organization_id,hotel_id,room_id) REFERENCES hotel_room_access_lab.room(organization_id,hotel_id,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS hotel_lab_active_assignment ON hotel_room_access_lab.assignment(line_id) WHERE state='ACTIVE';
CREATE INDEX IF NOT EXISTS hotel_lab_room_intervals ON hotel_room_access_lab.assignment(room_id,starts_at,ends_at);
CREATE TABLE IF NOT EXISTS hotel_room_access_lab.operation (
 sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
 id text PRIMARY KEY, organization_id text NOT NULL, hotel_id text NOT NULL,
 line_id text NOT NULL, assignment_id text NOT NULL, room_id text NOT NULL, credential_id text NOT NULL,
 kind text NOT NULL CHECK(kind IN ('ISSUE','REVOKE')),
 status text NOT NULL DEFAULT 'QUEUED' CHECK(status IN ('QUEUED','CLAIMED','APPLIED','FAILED','CANCELLED')),
 attempt_id text, attempt_count integer NOT NULL DEFAULT 0, acknowledged_fingerprint text,
 credential_token text, depends_on_issue_id text REFERENCES hotel_room_access_lab.operation(id),
 created_at timestamptz NOT NULL,
 UNIQUE(kind,credential_id),
 FOREIGN KEY(organization_id,hotel_id,line_id) REFERENCES hotel_room_access_lab.line(organization_id,hotel_id,id),
 FOREIGN KEY(organization_id,hotel_id,assignment_id) REFERENCES hotel_room_access_lab.assignment(organization_id,hotel_id,id),
 FOREIGN KEY(organization_id,hotel_id,room_id) REFERENCES hotel_room_access_lab.room(organization_id,hotel_id,id),
 CHECK(credential_token IS NULL OR credential_token LIKE 'lab-token-%')
);
CREATE TABLE IF NOT EXISTS hotel_room_access_lab.command (
 organization_id text NOT NULL, hotel_id text NOT NULL, request_id text NOT NULL,
 fingerprint text NOT NULL, result jsonb NOT NULL, PRIMARY KEY(organization_id,hotel_id,request_id)
);
CREATE TABLE IF NOT EXISTS hotel_room_access_lab.audit (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 organization_id text NOT NULL, hotel_id text NOT NULL,
 action text NOT NULL, subject_id text NOT NULL, evidence jsonb NOT NULL,
 recorded_at timestamptz NOT NULL
);
