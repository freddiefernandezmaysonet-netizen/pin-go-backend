# Managed hotel setup: preparation foundation

## Purpose

Pin&Go staff prepares a hotel's establishment, room categories and physical rooms before the hotel begins operating. This first release provides durable internal preparation records and a platform-admin editor. Existing property onboarding and operations continue to use their existing models and routes.

A `HotelSetup` belongs to one organization. Staff can select an existing organization or create an empty organization together with the setup. Creating that organization does not enroll it in a paid plan, create an owner login, authorize integrations or publish inventory. Owner name and email in the setup are contact details, not an account invitation or evidence of consent.

Owner invitations are deliberately deferred until the hotel owner entry flow is available: the current owner login can lead an organization without properties into property onboarding. Do not use the enterprise-brand provisioning flow to work around this limitation; branding and hotel implementation are separate concerns.

## Preparation states

| State | Meaning | How it changes |
| --- | --- | --- |
| `PREPARING` | Staff can save an incomplete establishment and room structure. | Every content save returns the setup to this state. |
| `PENDING_CONNECTIONS` | The saved structure passed the completeness checks. Integration authorization and operational validation are still pending. | An explicit submission of the saved version moves it here. |

Neither state enables guest stays. There is no activation endpoint, approval bypass, manual “active” flag, lock mapping or conversion into live `Property` records in this release. `PENDING_CONNECTIONS` is a structural milestone; it does not assert that TTLock, Channex, payments, cleaning or a card dispenser have been tested.

Categories describe room types and capacity. Physical rooms have their own stable keys and reference a category within the same setup. For example, a Double category can contain rooms 101 and 102. Submission requires at least one physical room in every category; incomplete categories can still be saved during preparation. These draft rooms must not be provisioned as separate Channex establishments. Distribution mapping and physical-room assignment require a separate integration design and acceptance test.

## Access and persistence

- All endpoints require an authenticated, currently active `PLATFORM_ADMIN`. Organization admins, members and cleaners cannot use this internal surface.
- An organization is selected explicitly at creation and cannot be changed by editing a setup.
- Setup data lives in dedicated tables. Saving or submitting a structure does not call payment, invitation, guest communication, lock, channel or property-provisioning services.
- Creation uses a UUID `clientRequestId` and a normalized request fingerprint. Retrying the same request returns its original setup; changing the payload under that key is a conflict.
- Mutations use the last saved integer `version`. A stale version returns a conflict and must not overwrite someone else's work. The dashboard retains the unsaved form until the operator explicitly reloads or discards it.
- Each committed version records a `CREATED`, `UPDATED` or `STRUCTURE_SUBMITTED` activity with the platform operator and time. Detail responses include the latest 50 activities. This records staff preparation; it does not represent owner approval.
- Preparation responses are not cacheable. The API returns selected organization fields and preparation data, never passwords or integration credentials.
- Cookie-authenticated writes use the existing trusted-origin check. Only this API prefix accepts JSON bodies up to 256 KB; the general parser limit is unchanged.

## API

Base path: `/api/internal/admin/hotel-setups`.

| Method and path | Purpose |
| --- | --- |
| `GET /organizations?query=...` | Find an existing organization by name or slug. Query length is 2–100 characters; results are bounded to 20. |
| `GET /?cursor=...&limit=...` | List preparation summaries with cursor pagination. Default limit 25; maximum 50. |
| `POST /` | Create a setup and optionally its empty organization in one transaction. |
| `GET /:id` | Read the saved structure and its validation issues. |
| `PUT /:id` | Replace the editable structure using the current version. |
| `POST /:id/submit-structure` | Check the saved structure and advance it to `PENDING_CONNECTIONS`. |

Create accepts:

```ts
{
  clientRequestId: string; // UUID, retained on retries
  organization: { id: string } | { name: string };
  profile: {
    name: string;
    address1?: string | null;
    city?: string | null;
    region?: string | null;
    country?: string | null;
    postalCode?: string | null;
    timezone?: string | null;
    checkInTime?: string | null;
    checkOutTime?: string | null;
    ownerName?: string | null;
    ownerEmail?: string | null;
  };
  categories: Array<{ key: string; name: string; capacity: number }>;
  rooms: Array<{
    key: string;
    label: string;
    categoryKey: string;
    floor?: string | null;
  }>;
}
```

Category and room keys are UUIDs. A preparation record supports up to 100 categories and 500 rooms, with occupancy from 1 to 50 per category. Category names and room labels must be unique within the hotel after Unicode normalization, whitespace normalization and conversion to lowercase. Timezones must be named zones accepted by the runtime, such as `America/Puerto_Rico` or `UTC`, rather than numeric UTC offsets.

Updates accept `{ version, profile, categories, rooms }`; they do not accept `organization`, a status, approval fields or operational identifiers. Submission accepts only `{ version }` and validates persisted data. Save unsaved changes before submitting.

Successful detail responses contain `{ ok: true, item }`. Creation additionally returns `replayed` and uses HTTP 201 for a new setup or HTTP 200 for a retry. An item contains `id`, `organization`, `profile`, `categories`, `rooms`, `status`, `version`, timestamps, `validationIssues` and `activity`. An issue identifies its `field`, `code` and `message`.

Errors use `{ ok: false, error, message?, issues? }`. Input failures return HTTP 400; unknown setups return 404; stale versions, changed retry payloads and incomplete submissions return 409. The client must treat a failed or interrupted save as unconfirmed and reconcile it before beginning a different creation attempt.

## Verification and release order

The dedicated tests cover authorization, validation, idempotent creation, concurrent editing, state transitions and database scoping. The database suite must use an explicitly designated, isolated test database. It must never use an application production database. The frontend checks cover actual preparation interactions, retained edits on conflicts and responsive form layout.

Backend checks:

```sh
npm run test:hotel-setups
npm run typecheck:hotel-setups
node --import tsx --test tests/managed-hotel-setup.database.test.ts
```

The database test is explicitly opt-in through `HOTEL_SETUP_TEST_DATABASE_URL`. Its guard requires a localhost PostgreSQL database named `pingo_hotel_setup_test`. A run without that variable skips the database suite and must not be reported as database verification. The dedicated GitHub Actions workflow provisions disposable PostgreSQL, checks the exact additive migration when this schema is introduced, and runs the service tests with real transactions.

Review the additive Prisma migration before release. Apply the approved migration before enabling the backend endpoints, then release the matching dashboard. Generate the Prisma client from the updated schema during the build. No live hotel records, integration authorizations or guest activity are needed to deploy this preparation surface.

The feature branch disables Vercel deployment for that dashboard branch so the draft remains a code review until release is approved. This does not change the existing production branch configuration.

## Next operational milestone

Before admitting a hotel pilot, complete a hotel-specific owner invitation and login destination, owner review of business policies, room-to-lock mapping, common entrances, reservation-to-room assignment, cleaning readiness and a controlled activation gate. Reuse the platform's existing automation authority and preserve the certified Channex integration boundary. Hotel commercial terms remain an explicit business decision; property or per-lock prices are not automatically assigned here.

The SK-AD390 integration is a subsequent hardware path. It needs physical-card UID reconciliation, a local controller, confirmation of card movement and pickup, failure recovery, and TTLock permission tests on the real device. Creating a hotel setup does not establish dispenser compatibility.
