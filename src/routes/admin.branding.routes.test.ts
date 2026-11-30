import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express, { type RequestHandler } from "express";
import { prisma } from "../lib/prisma.js";
import { adminBrandingRouter } from "./admin.branding.routes.js";

type TestUser = {
  id: string;
  orgId: string;
  role: string;
};

type RouterLayer = {
  route?: {
    path: string;
    methods: Record<string, boolean>;
    stack: unknown[];
  };
};

type MutablePrisma = {
  $transaction: (
    operation: (transaction: unknown) => Promise<unknown>,
    options?: unknown
  ) => Promise<unknown>;
  dashboardUser: {
    findUnique: (...args: unknown[]) => Promise<unknown>;
  };
  organization: {
    findUnique: (...args: unknown[]) => Promise<unknown>;
    findMany: (...args: unknown[]) => Promise<unknown>;
  };
};

const mutablePrisma = prisma as unknown as MutablePrisma;

async function withTransactionStub<T>(
  transaction: MutablePrisma["$transaction"],
  action: () => Promise<T>
): Promise<T> {
  const originalTransaction = mutablePrisma.$transaction;
  mutablePrisma.$transaction = transaction;
  try {
    return await action();
  } finally {
    mutablePrisma.$transaction = originalTransaction;
  }
}

async function withStatusReadStubs<T>(
  input: {
    dashboardUserFindUnique: (...args: unknown[]) => Promise<unknown>;
    organizationFindUnique: (...args: unknown[]) => Promise<unknown>;
  },
  action: () => Promise<T>
): Promise<T> {
  const originalDashboardUserFindUnique =
    mutablePrisma.dashboardUser.findUnique;
  const originalOrganizationFindUnique =
    mutablePrisma.organization.findUnique;
  mutablePrisma.dashboardUser.findUnique = input.dashboardUserFindUnique;
  mutablePrisma.organization.findUnique = input.organizationFindUnique;

  try {
    return await action();
  } finally {
    mutablePrisma.dashboardUser.findUnique = originalDashboardUserFindUnique;
    mutablePrisma.organization.findUnique = originalOrganizationFindUnique;
  }
}

async function withSearchReadStubs<T>(
  input: {
    dashboardUserFindUnique: (...args: unknown[]) => Promise<unknown>;
    organizationFindMany: (...args: unknown[]) => Promise<unknown>;
  },
  action: () => Promise<T>
): Promise<T> {
  const originalDashboardUserFindUnique =
    mutablePrisma.dashboardUser.findUnique;
  const originalOrganizationFindMany = mutablePrisma.organization.findMany;
  mutablePrisma.dashboardUser.findUnique = input.dashboardUserFindUnique;
  mutablePrisma.organization.findMany = input.organizationFindMany;

  try {
    return await action();
  } finally {
    mutablePrisma.dashboardUser.findUnique = originalDashboardUserFindUnique;
    mutablePrisma.organization.findMany = originalOrganizationFindMany;
  }
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
    server.closeAllConnections?.();
  });
}

async function requestRoute(
  path: string,
  init: RequestInit,
  user?: TestUser
): Promise<Response> {
  const app = express();
  app.use(express.json());

  if (user) {
    const injectUser: RequestHandler = (req, _res, next) => {
      (req as typeof req & { user: TestUser }).user = user;
      next();
    };
    app.use(injectUser);
  }

  app.use(adminBrandingRouter);
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const address = server.address() as AddressInfo;

  try {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        Connection: "close",
        ...init.headers,
      },
    });
    const body = await response.arrayBuffer();
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } finally {
    await closeServer(server);
  }
}

function platformAdmin(): TestUser {
  return {
    id: "platform-admin-a",
    orgId: "pin-go-organization",
    role: "PLATFORM_ADMIN",
  };
}

function validIdentity() {
  return {
    displayName: "Casa Azul Management",
    logoUrl: "https://cdn.example.com/logo.png",
    logoPublicId: "brands/casa-azul/logo",
    faviconUrl: "https://cdn.example.com/favicon.png",
    faviconPublicId: "brands/casa-azul/favicon",
    primaryColor: "#155EEF",
  };
}

test("owner invitation creation and revocation report concurrency conflicts as retryable 503", async () => {
  for (const code of ["P2002", "P2034"]) {
    await withTransactionStub(async () => {
      throw { code, message: "private database conflict details" };
    }, async () => {
      for (const path of [
        "/api/internal/admin/branding/organizations/organization-a/owner-invitations",
        "/api/internal/admin/branding/owner-invitations/invitation-a/revoke",
      ]) {
        const response = await requestRoute(path, {
          method: "POST",
          body: JSON.stringify({ email: "owner@example.com" }),
        }, platformAdmin());
        assert.equal(response.status, 503);
        assert.equal(response.headers.get("cache-control"), "no-store");
        const body = await response.json() as Record<string, unknown>;
        assert.equal(body.ok, false);
        assert.equal(body.error, "ORGANIZATION_INVITATION_RETRY_REQUIRED");
        assert.equal(JSON.stringify(body).includes("private database conflict details"), false);
        assert.equal(JSON.stringify(body).includes(code), false);
        assert.equal(body.token, undefined);
      }
    });
  }
});

test("router exposes only the thirteen approved internal operations", () => {
  const layers = (
    adminBrandingRouter as unknown as { stack: RouterLayer[] }
  ).stack;
  const surface = layers
    .filter((layer) => layer.route)
    .map((layer) => {
      const route = layer.route!;
      const method = Object.entries(route.methods).find(
        ([, enabled]) => enabled
      )?.[0];
      return `${method?.toUpperCase()} ${route.path}`;
    });

  assert.deepEqual(surface, [
    "GET /api/internal/admin/branding/organizations/search",
    "GET /api/internal/admin/branding/organizations/by-slug/:organizationSlug/status",
    "GET /api/internal/admin/branding/organizations/:organizationId/status",
    "POST /api/internal/admin/branding/enterprise-onboarding",
    "POST /api/internal/admin/branding/organizations/:organizationId/initialize",
    "POST /api/internal/admin/branding/profiles/:brandProfileId/revisions",
    "POST /api/internal/admin/branding/profiles/:brandProfileId/revisions/:brandRevisionId/submit",
    "POST /api/internal/admin/branding/profiles/:brandProfileId/domains",
    "PATCH /api/internal/admin/branding/profiles/:brandProfileId/domains/:brandDomainId/status",
    "POST /api/internal/admin/branding/profiles/:brandProfileId/publish",
    "POST /api/internal/admin/branding/profiles/:brandProfileId/suspend",
    "POST /api/internal/admin/branding/organizations/:organizationId/owner-invitations",
    "POST /api/internal/admin/branding/owner-invitations/:invitationId/revoke",
  ]);

  for (const layer of layers.filter((item) => item.route)) {
    assert.equal(layer.route?.stack.length, 2);
  }
});

test("unauthenticated request is rejected before administrative action", async () => {
  const response = await requestRoute(
    "/api/internal/admin/branding/enterprise-onboarding",
    {
      method: "POST",
      body: JSON.stringify({}),
    }
  );

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "UNAUTHENTICATED" });
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("organization roles are rejected even with an authenticated session", async () => {
  for (const role of ["ORG_ADMIN", "ADMIN", "MEMBER"]) {
    const response = await requestRoute(
      "/api/internal/admin/branding/enterprise-onboarding",
      {
        method: "POST",
        body: JSON.stringify({}),
      },
      {
        id: `${role.toLowerCase()}-a`,
        orgId: "organization-a",
        role,
      }
    );

    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), {
      ok: false,
      error: "PLATFORM_ADMIN_REQUIRED",
    });
  }
});

test("organization role cannot read enterprise branding status", async () => {
  const response = await requestRoute(
    "/api/internal/admin/branding/organizations/organization-a/status",
    { method: "GET" },
    {
      id: "org-admin-a",
      orgId: "organization-a",
      role: "ORG_ADMIN",
    }
  );

  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), {
    ok: false,
    error: "PLATFORM_ADMIN_REQUIRED",
  });
});

test("active PLATFORM_ADMIN searches organizations without exposing database ids", async () => {
  let organizationQuery: unknown;

  await withSearchReadStubs(
    {
      dashboardUserFindUnique: async () => ({
        role: "PLATFORM_ADMIN",
        isActive: true,
      }),
      organizationFindMany: async (...args) => {
        organizationQuery = args[0];
        return [
          {
            name: "Remanso de Paz Property Management LLc",
            slug: "remansodepaz",
            brandProfile: null,
            _count: { properties: 1 },
          },
        ];
      },
    },
    async () => {
      const response = await requestRoute(
        "/api/internal/admin/branding/organizations/search?query=Remanso",
        { method: "GET" },
        platformAdmin()
      );

      assert.equal(response.status, 200);
      const body = await response.json();
      assert.deepEqual(body, {
        ok: true,
        data: {
          organizations: [
            {
              name: "Remanso de Paz Property Management LLc",
              slug: "remansodepaz",
              propertyCount: 1,
              brandStatus: null,
            },
          ],
        },
      });
      assert.equal(JSON.stringify(body).includes("organization-a"), false);
      assert.equal(JSON.stringify(body).includes('"id"'), false);
    }
  );

  assert.deepEqual(
    (
      organizationQuery as {
        where: { OR: Array<Record<string, unknown>> };
        take: number;
      }
    ).where.OR,
    [
      { name: { contains: "Remanso", mode: "insensitive" } },
      { slug: { contains: "remanso", mode: "insensitive" } },
    ]
  );
  assert.equal(
    (organizationQuery as { take: number }).take,
    20
  );
});

test("organization search rejects an unsafe query before organization reads", async () => {
  let organizationReads = 0;

  await withSearchReadStubs(
    {
      dashboardUserFindUnique: async () => ({
        role: "PLATFORM_ADMIN",
        isActive: true,
      }),
      organizationFindMany: async () => {
        organizationReads += 1;
        return [];
      },
    },
    async () => {
      const response = await requestRoute(
        "/api/internal/admin/branding/organizations/search?query=a",
        { method: "GET" },
        platformAdmin()
      );

      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), {
        ok: false,
        error: "ADMIN_BRANDING_INPUT_INVALID",
        field: "query",
        message: "query must contain between 2 and 100 characters.",
      });
    }
  );

  assert.equal(organizationReads, 0);
});

test("active PLATFORM_ADMIN opens branding status by public organization slug", async () => {
  let organizationQuery: unknown;

  await withStatusReadStubs(
    {
      dashboardUserFindUnique: async () => ({
        role: "PLATFORM_ADMIN",
        isActive: true,
      }),
      organizationFindUnique: async (...args) => {
        organizationQuery = args[0];
        return {
          id: "organization-a",
          name: "Remanso de Paz Property Management LLc",
          slug: "remansodepaz",
          createdAt: new Date("2026-08-15T20:00:00.000Z"),
          brandProfile: null,
          organizationInvitations: [],
        };
      },
    },
    async () => {
      const response = await requestRoute(
        "/api/internal/admin/branding/organizations/by-slug/remansodepaz/status",
        { method: "GET" },
        platformAdmin()
      );

      assert.equal(response.status, 200);
      const body = (await response.json()) as {
        data: { organization: { slug: string } };
      };
      assert.equal(body.data.organization.slug, "remansodepaz");
    }
  );

  assert.deepEqual(
    (organizationQuery as { where: Record<string, unknown> }).where,
    { slug: "remansodepaz" }
  );
});

test("active PLATFORM_ADMIN reads safe enterprise branding status", async () => {
  let organizationQuery: unknown;

  await withStatusReadStubs(
    {
      dashboardUserFindUnique: async () => ({
        role: "PLATFORM_ADMIN",
        isActive: true,
      }),
      organizationFindUnique: async (...args) => {
        organizationQuery = args[0];
        return {
          id: "organization-a",
          name: "Casa Azul Management",
          slug: "casa-azul-management",
          createdAt: new Date("2026-08-15T20:00:00.000Z"),
          brandProfile: {
            id: "brand-profile-a",
            organizationId: "organization-a",
            experienceType: "ENTERPRISE_BRANDED",
            status: "DRAFT",
            activeRevisionId: null,
            activeDomainId: null,
            createdAt: new Date("2026-08-15T20:00:00.000Z"),
            updatedAt: new Date("2026-08-15T20:00:00.000Z"),
            revisions: [
              {
                id: "brand-revision-a",
                version: 1,
                displayName: "Casa Azul Management",
                logoUrl: "https://cdn.example.com/logo.png",
                faviconUrl: "https://cdn.example.com/favicon.png",
                primaryColor: "#155EEF",
                approvalStatus: "DRAFT",
                approvedAt: null,
                rejectedAt: null,
                rejectionReason: null,
                createdAt: new Date("2026-08-15T20:00:00.000Z"),
                updatedAt: new Date("2026-08-15T20:00:00.000Z"),
              },
            ],
            domains: [
              {
                id: "brand-domain-a",
                hostname: "portal.casa-azul.example",
                type: "CUSTOM_DOMAIN",
                status: "PENDING_CONFIGURATION",
                provider: "VERCEL",
                providerDomainId: null,
                verifiedAt: null,
                activatedAt: null,
                retiredAt: null,
                redirectUntil: null,
                createdAt: new Date("2026-08-15T20:00:00.000Z"),
                updatedAt: new Date("2026-08-15T20:00:00.000Z"),
              },
            ],
          },
          organizationInvitations: [
            {
              id: "invitation-a",
              email: "owner@casa-azul.example",
              role: "ORG_ADMIN",
              expiresAt: new Date("2026-08-18T20:00:00.000Z"),
              acceptedAt: null,
              revokedAt: null,
              createdAt: new Date("2026-08-15T20:00:00.000Z"),
            },
          ],
        };
      },
    },
    async () => {
      const response = await requestRoute(
        "/api/internal/admin/branding/organizations/organization-a/status",
        { method: "GET" },
        platformAdmin()
      );

      assert.equal(response.status, 200);
      const body = (await response.json()) as {
        ok: boolean;
        data: {
          organization: {
            id: string;
            organizationInvitations: Array<Record<string, unknown>>;
          };
        };
      };
      assert.equal(body.ok, true);
      assert.equal(body.data.organization.id, "organization-a");
      assert.equal(
        body.data.organization.organizationInvitations[0]?.email,
        "owner@casa-azul.example"
      );
      assert.equal(JSON.stringify(body).includes("tokenHash"), false);
    }
  );

  const invitationSelect = (
    organizationQuery as {
      select: {
        organizationInvitations: {
          select: Record<string, boolean>;
        };
      };
    }
  ).select.organizationInvitations.select;
  assert.equal("tokenHash" in invitationSelect, false);
});

test("inactive PLATFORM_ADMIN cannot read branding status", async () => {
  let organizationReads = 0;

  await withStatusReadStubs(
    {
      dashboardUserFindUnique: async () => ({
        role: "PLATFORM_ADMIN",
        isActive: false,
      }),
      organizationFindUnique: async () => {
        organizationReads += 1;
        return null;
      },
    },
    async () => {
      const response = await requestRoute(
        "/api/internal/admin/branding/organizations/organization-a/status",
        { method: "GET" },
        platformAdmin()
      );

      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), {
        ok: false,
        error: "PLATFORM_ADMIN_REQUIRED",
      });
    }
  );

  assert.equal(organizationReads, 0);
});

test("branding status returns 404 for an unknown organization", async () => {
  await withStatusReadStubs(
    {
      dashboardUserFindUnique: async () => ({
        role: "PLATFORM_ADMIN",
        isActive: true,
      }),
      organizationFindUnique: async () => null,
    },
    async () => {
      const response = await requestRoute(
        "/api/internal/admin/branding/organizations/missing/status",
        { method: "GET" },
        platformAdmin()
      );

      assert.equal(response.status, 404);
      assert.deepEqual(await response.json(), {
        ok: false,
        error: "ADMIN_BRANDING_ORGANIZATION_NOT_FOUND",
      });
    }
  );
});

test("enterprise onboarding validates required fields before opening a transaction", async () => {
  let transactionCount = 0;

  await withTransactionStub(
    async () => {
      transactionCount += 1;
      throw new Error("transaction must not open");
    },
    async () => {
      const response = await requestRoute(
        "/api/internal/admin/branding/enterprise-onboarding",
        {
          method: "POST",
          body: JSON.stringify({
            organizationName: "Casa Azul Management",
          }),
        },
        platformAdmin()
      );

      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), {
        ok: false,
        error: "ADMIN_BRANDING_INPUT_INVALID",
        field: "organizationSlug",
        message: "organizationSlug must be a string.",
      });
    }
  );

  assert.equal(transactionCount, 0);
});

test("enterprise onboarding returns one safe invitation token after atomic provisioning", async () => {
  let transactionCount = 0;
  let transactionOptions: unknown;
  let invitationCreate: unknown;
  let dashboardUserCreateCount = 0;

  const transactionClient = {
    dashboardUser: {
      findUnique: async (args: { where: Record<string, string> }) => {
        if (args.where.id === "platform-admin-a") {
          return {
            id: "platform-admin-a",
            role: "PLATFORM_ADMIN",
            isActive: true,
          };
        }
        return null;
      },
      create: async () => {
        dashboardUserCreateCount += 1;
        throw new Error("owner must not be created during onboarding");
      },
    },
    organization: {
      findUnique: async () => null,
      create: async () => ({
        id: "organization-a",
        name: "Casa Azul Management",
        slug: "casa-azul-management",
        createdAt: new Date("2026-08-15T20:00:00.000Z"),
      }),
    },
    brandProfile: {
      create: async () => ({
        id: "brand-profile-a",
        organizationId: "organization-a",
        experienceType: "ENTERPRISE_BRANDED",
        status: "DRAFT",
      }),
    },
    brandRevision: {
      create: async () => ({
        id: "brand-revision-a",
        brandProfileId: "brand-profile-a",
        version: 1,
        approvalStatus: "DRAFT",
      }),
    },
    brandDomain: {
      findUnique: async () => null,
      create: async () => ({
        id: "brand-domain-a",
        brandProfileId: "brand-profile-a",
        hostname: "portal.casa-azul.example",
        type: "CUSTOM_DOMAIN",
        status: "PENDING_CONFIGURATION",
      }),
    },
    organizationInvitation: {
      create: async (args: unknown) => {
        invitationCreate = args;
        return {
          id: "invitation-a",
          organizationId: "organization-a",
          email: "owner@casa-azul.example",
          role: "ORG_ADMIN",
          expiresAt: new Date("2026-08-18T20:00:00.000Z"),
          createdAt: new Date("2026-08-15T20:00:00.000Z"),
        };
      },
    },
  };

  await withTransactionStub(
    async (operation, options) => {
      transactionCount += 1;
      transactionOptions = options;
      return operation(transactionClient);
    },
    async () => {
      const response = await requestRoute(
        "/api/internal/admin/branding/enterprise-onboarding",
        {
          method: "POST",
          body: JSON.stringify({
            organizationName: "Casa Azul Management",
            organizationSlug: "casa-azul-management",
            ownerEmail: "owner@casa-azul.example",
            ...validIdentity(),
            hostname: "portal.casa-azul.example",
            domainType: "CUSTOM_DOMAIN",
          }),
        },
        platformAdmin()
      );

      assert.equal(response.status, 201);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const body = (await response.json()) as {
        ok: boolean;
        data: {
          invitationToken: string;
          organization: Record<string, unknown>;
          invitation: Record<string, unknown>;
        };
      };
      assert.equal(body.ok, true);
      assert.equal(body.data.organization.id, "organization-a");
      assert.equal(body.data.invitation.email, "owner@casa-azul.example");
      assert.match(body.data.invitationToken, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(body.data.invitation.tokenHash, undefined);

      const persistedInvitation = invitationCreate as {
        data: { tokenHash: string };
      };
      assert.match(persistedInvitation.data.tokenHash, /^[a-f0-9]{64}$/);
      assert.notEqual(
        persistedInvitation.data.tokenHash,
        body.data.invitationToken
      );
    }
  );

  assert.equal(transactionCount, 1);
  assert.deepEqual(transactionOptions, { isolationLevel: "Serializable" });
  assert.equal(dashboardUserCreateCount, 0);
});

test("PLATFORM_ADMIN receives controlled validation for incomplete identity", async () => {
  const response = await requestRoute(
    "/api/internal/admin/branding/organizations/organization-a/initialize",
    {
      method: "POST",
      body: JSON.stringify({
        displayName: "Casa Azul Management",
      }),
    },
    platformAdmin()
  );

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    ok: false,
    error: "ADMIN_BRANDING_INPUT_INVALID",
    field: "logoUrl",
    message: "logoUrl must be a string.",
  });
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("invalid domain type is rejected before service or database access", async () => {
  const response = await requestRoute(
    "/api/internal/admin/branding/organizations/organization-a/initialize",
    {
      method: "POST",
      body: JSON.stringify({
        ...validIdentity(),
        hostname: "portal.casa-azul.example",
        domainType: "UNKNOWN_DOMAIN",
      }),
    },
    platformAdmin()
  );

  assert.equal(response.status, 400);
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body.error, "ADMIN_BRANDING_INPUT_INVALID");
  assert.equal(body.field, "domainType");
});

test("invalid domain status is rejected before service or database access", async () => {
  const response = await requestRoute(
    "/api/internal/admin/branding/profiles/brand-profile-a/domains/brand-domain-a/status",
    {
      method: "PATCH",
      body: JSON.stringify({ toStatus: "UNKNOWN" }),
    },
    platformAdmin()
  );

  assert.equal(response.status, 400);
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body.error, "ADMIN_BRANDING_INPUT_INVALID");
  assert.equal(body.field, "toStatus");
});

test("invalid redirect date is rejected before service or database access", async () => {
  const response = await requestRoute(
    "/api/internal/admin/branding/profiles/brand-profile-a/domains/brand-domain-a/status",
    {
      method: "PATCH",
      body: JSON.stringify({
        toStatus: "VERIFYING",
        redirectUntil: "not-a-date",
      }),
    },
    platformAdmin()
  );

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    ok: false,
    error: "ADMIN_BRANDING_INPUT_INVALID",
    field: "redirectUntil",
    message: "redirectUntil must be a valid ISO date string.",
  });
});
