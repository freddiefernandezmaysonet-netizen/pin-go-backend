import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

const domainDirectory = dirname(fileURLToPath(import.meta.url));
const persistenceDirectory = resolve(domainDirectory, "../hotel-inventory-persistence");
const persistenceFiles = new Set(["model.ts", "access.ts", "promotion.ts", "repository.ts"]
  .map(name => join(persistenceDirectory, name)));
const stayDirectory = resolve(domainDirectory, "../hotel-stay-changes");
const stayFiles = new Set(["model.ts", "policy.ts", "service.ts"].map(name => join(stayDirectory, name)));
const proposalDirectory = resolve(domainDirectory, "../hotel-stay-proposals");
const proposalFiles = new Set(["model.ts", "policy.ts", "service.ts"].map(name => join(proposalDirectory, name)));
const proposalRoute = resolve(domainDirectory, "../routes/hotel-stay-proposals.routes.ts");
const serverFile = resolve(domainDirectory, "../server.ts");
const reviewedConsumers = new Set([...persistenceFiles, ...stayFiles, ...proposalFiles]);

function inspectSyntax(filename: string) {
  const imports: string[] = [], forbiddenCalls: string[] = [], environmentReads: string[] = [];
  const source = ts.createSourceFile(filename, readFileSync(filename, "utf8"), ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node): void {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      imports.push(node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      const target = node.arguments[0];
      imports.push(target && ts.isStringLiteral(target) ? target.text : "COMPUTED_IMPORT");
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const expression = node.expression;
      const name = ts.isIdentifier(expression) ? expression.text : ts.isPropertyAccessExpression(expression) ? expression.name.text : "";
      if (["fetch", "WebSocket", "XMLHttpRequest", "eval", "Function", "PrismaClient", "$queryRawUnsafe", "$executeRawUnsafe"].includes(name)) forbiddenCalls.push(name);
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "process" && node.name.text === "env") {
      environmentReads.push("process.env");
    }
    if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "process" &&
        node.argumentExpression && ts.isStringLiteral(node.argumentExpression) && node.argumentExpression.text === "env") {
      environmentReads.push("process[env]");
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return { imports, forbiddenCalls, environmentReads };
}

test("inventory domain has no provider, database, environment or network dependency", () => {
  const allowed = new Set(["node:crypto", "./model", "./model.js", "./configuration", "./configuration.js", "./availability", "./availability.js"]);
  const productionFiles = readdirSync(domainDirectory).filter(name => name.endsWith(".ts") && !name.includes(".test"));
  assert.ok(productionFiles.includes("model.ts"));
  assert.ok(productionFiles.includes("configuration.ts"));
  assert.ok(productionFiles.includes("availability.ts"));
  assert.ok(productionFiles.includes("booking-state.ts"));
  for (const name of productionFiles) {
    const syntax = inspectSyntax(join(domainDirectory, name));
    for (const dependency of syntax.imports) assert.ok(allowed.has(dependency), `${name} imports outside the pure domain: ${dependency}`);
    assert.deepEqual(syntax.forbiddenCalls, [], `${name} invokes an external or dynamic capability`);
    assert.deepEqual(syntax.environmentReads, [], `${name} reads runtime credentials/configuration`);
  }
});

test("only reviewed persistence and planning files consume inventory; the staff proposal prototype remains unmounted", () => {
  function inspect(directory: string): void {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const filename = join(directory, entry.name);
      if (filename === domainDirectory) continue;
      if (entry.isDirectory()) inspect(filename);
      else if (/\.(?:[cm]?js|tsx?)$/.test(entry.name) && !entry.name.includes(".test")) {
        for (const dependency of inspectSyntax(filename).imports) {
          assert.ok(!dependency.includes("hotel-inventory") || reviewedConsumers.has(filename),
            `${filename} mounts the inventory contract before operational integration`);
          assert.ok(!dependency.includes("hotel-stay-changes") || stayFiles.has(filename) || proposalFiles.has(filename),
            `${filename} mounts night-based stay planning before operational integration`);
          assert.ok(!dependency.includes("hotel-stay-proposals") || proposalFiles.has(filename) || filename === proposalRoute,
            `${filename} mounts the staff proposal prototype in the operational journey`);
        }
      }
    }
  }
  inspect(resolve(domainDirectory, ".."));
  assert.doesNotMatch(readFileSync(serverFile, "utf8"), /\bbuildHotelStayProposalsRouter\b/,
    "routine hotel changes must not expose the manual staff-approval prototype");
});

test("proposal policy and persistence have no payment, guest, provider or inventory-writer capabilities", () => {
  const sourceFiles = readdirSync(proposalDirectory).filter(name => name.endsWith(".ts") && !name.includes(".test"));
  assert.deepEqual(new Set(sourceFiles.map(name => join(proposalDirectory, name))), proposalFiles);
  const pure = new Set([
    "node:crypto", "./model.js", "../hotel-inventory/model.js", "../hotel-inventory/configuration.js",
    "../hotel-stay-changes/model.js", "../hotel-stay-changes/policy.js",
  ]);
  const persistence = new Set([...pure, "@prisma/client", "./policy.js", "../hotel-stay-changes/service.js",
    "../hotel-inventory-persistence/access.js", "../hotel-inventory-persistence/model.js", "../hotel-inventory-persistence/repository.js"]);
  for (const filename of proposalFiles) {
    const syntax = inspectSyntax(filename), allowed = filename.endsWith("/service.ts") ? persistence : pure;
    for (const dependency of syntax.imports) assert.ok(allowed.has(dependency), `${filename} imports an unreviewed capability: ${dependency}`);
    assert.deepEqual(syntax.forbiddenCalls, [], `${filename} opens an external or unsafe capability`);
    assert.deepEqual(syntax.environmentReads, [], `${filename} reads runtime credentials/configuration`);
    assert.doesNotMatch(readFileSync(filename, "utf8"), /\b(?:applyHotelStayChange|applyHotelInventoryBooking|persistHotelInventoryTransitionInTransaction)\b/,
      "a staff proposal must never execute the night plan or mutate inventory");
  }
});

test("proposal HTTP surface only consumes the staff service and established authentication/origin guards", () => {
  const allowed = new Set(["express", "@prisma/client", "../middleware/requireAuth.js", "../services/reviews/review-route-security.js",
    "../hotel-stay-proposals/model.js", "../hotel-stay-proposals/service.js"]);
  const syntax = inspectSyntax(proposalRoute);
  for (const dependency of syntax.imports) assert.ok(allowed.has(dependency), `proposal route imports an unreviewed capability: ${dependency}`);
  assert.deepEqual(syntax.forbiddenCalls, []);
  assert.deepEqual(syntax.environmentReads, []);
});

test("stay planning has an explicit pure policy boundary and no providers or runtime configuration", () => {
  const sourceFiles = readdirSync(stayDirectory).filter(name => name.endsWith(".ts") && !name.includes(".test"));
  assert.deepEqual(new Set(sourceFiles.map(name => join(stayDirectory, name))), stayFiles);
  const allowed = new Set([
    "node:crypto", "./model.js", "../hotel-inventory/model.js", "../hotel-inventory/configuration.js",
    "../hotel-inventory/availability.js", "../hotel-inventory/booking-state.js",
  ]);
  for (const name of ["model.ts", "policy.ts"]) {
    const syntax = inspectSyntax(join(stayDirectory, name));
    for (const dependency of syntax.imports) assert.ok(allowed.has(dependency), `${name} imports outside the pure stay policy: ${dependency}`);
    assert.deepEqual(syntax.forbiddenCalls, [], `${name} opens an external or dynamic capability`);
    assert.deepEqual(syntax.environmentReads, [], `${name} reads runtime credentials/configuration`);
  }
});

test("stay persistence uses the existing injected transaction and has no provider or public-flow imports", () => {
  const allowed = new Set([
    "node:crypto", "@prisma/client", "./model.js", "./policy.js",
    "../hotel-inventory/configuration.js", "../hotel-inventory/model.js", "../hotel-inventory/booking-state.js",
    "../hotel-inventory-persistence/access.js", "../hotel-inventory-persistence/model.js",
    "../hotel-inventory-persistence/repository.js",
  ]);
  const filename = join(stayDirectory, "service.ts"), syntax = inspectSyntax(filename);
  for (const dependency of syntax.imports) assert.ok(allowed.has(dependency), `${filename} imports an unreviewed capability: ${dependency}`);
  assert.deepEqual(syntax.forbiddenCalls, [], `${filename} opens an external or unsafe capability`);
  assert.deepEqual(syntax.environmentReads, [], `${filename} reads runtime credentials/configuration`);
});

test("persistence uses injected database transactions without providers, credentials or unsafe SQL", () => {
  const allowed = new Set([
    "@prisma/client", "node:crypto", "./model.js", "./access.js", "./repository.js",
    "../hotel-inventory/model.js", "../hotel-inventory/configuration.js",
    "../hotel-inventory/availability.js", "../hotel-inventory/booking-state.js",
    "../services/hotel-setup.service.js", "../services/hotel-setup.policy.js",
  ]);
  const sourceFiles = readdirSync(persistenceDirectory).filter(name => name.endsWith(".ts") && !name.includes(".test"));
  assert.deepEqual(new Set(sourceFiles.map(name => join(persistenceDirectory, name))), persistenceFiles);
  for (const filename of persistenceFiles) {
    const syntax = inspectSyntax(filename);
    for (const dependency of syntax.imports) assert.ok(allowed.has(dependency), `${filename} imports an unreviewed capability: ${dependency}`);
    assert.deepEqual(syntax.forbiddenCalls, [], `${filename} opens an external or unsafe capability`);
    assert.deepEqual(syntax.environmentReads, [], `${filename} reads runtime credentials/configuration`);
  }
});
