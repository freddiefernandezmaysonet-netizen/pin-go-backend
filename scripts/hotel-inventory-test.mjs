/**
 * Disposable PostgreSQL verification, with an explicitly supplied installed
 * embedded-postgres runtime. No repository dependency or provider is added.
 *
 * node scripts/hotel-inventory-test.mjs --embedded-runtime /absolute/runtime
 * The runtime directory must contain node_modules/embedded-postgres.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, chmod } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== "--embedded-runtime" || !isAbsolute(args[1])) {
  throw new Error("Usage: node scripts/hotel-inventory-test.mjs --embedded-runtime /absolute/installed/runtime");
}
const runtimeRequire = createRequire(join(args[1], "package.json"));
const { default: EmbeddedPostgres } = await import(pathToFileURL(runtimeRequire.resolve("embedded-postgres")).href);
const runDirectory = await mkdtemp(join(tmpdir(), "pingo-hotel-inventory-"));
await chmod(runDirectory, 0o755);
const databaseDirectory = join(runDirectory, "postgres");
await mkdir(databaseDirectory);
const database = "pingo_hotel_inventory_test";
const port = 55450;
const password = "inventory-disposable-local-only";
const url = `postgresql://postgres:${password}@127.0.0.1:${port}/${database}`;
const env = {
  PATH: process.env.PATH,
  LANG: "C.UTF-8",
  NODE_ENV: "test",
  CI: "true",
  DATABASE_URL: url,
  HOTEL_INVENTORY_TEST_DATABASE_URL: url,
  HOTEL_INVENTORY_TEST_MODE: "1",
};
const configFile = join(runDirectory, "prisma-test.config.mjs");
await writeFile(configFile, `export default ${JSON.stringify({
  schema: join(repository, "prisma"),
  migrations: { path: join(repository, "prisma", "migrations") },
}, null, 2)};\n`);
const redact = value => String(value).replaceAll(url, "[isolated-local-database]").replaceAll(password, "[local-test-password]");

async function run(command, commandArgs, logName, compact = false) {
  const child = spawn(command, commandArgs, { cwd: repository, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", data => { output += data; });
  child.stderr.on("data", data => { output += data; });
  const exitCode = await new Promise((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", code => resolveExit(code ?? 1));
  });
  const safeOutput = redact(output);
  const logFile = join(runDirectory, logName);
  await writeFile(logFile, safeOutput, { mode: 0o600 });
  if (compact && exitCode === 0) {
    console.log(JSON.stringify({ step: logName, result: "PASS", outputFile: logFile }));
  } else {
    process.stdout.write(safeOutput);
    console.log(JSON.stringify({ step: logName, exitCode, outputFile: logFile }));
  }
  assert.equal(exitCode, 0, `${logName} failed; inspect ${logFile}`);
}

const pg = new EmbeddedPostgres({ databaseDir: databaseDirectory, port, user: "postgres", password,
  persistent: true, createPostgresUser: false, autoRehydrateSymlinks: true,
  postgresFlags: ["-h", "127.0.0.1", "-k", ""], onLog: () => {},
  onError: message => { if (/ERROR|FATAL/.test(String(message))) console.error(redact(message)); },
});
try {
  await pg.initialise();
  await pg.start();
  const admin = pg.getPgClient("postgres", "127.0.0.1");
  await admin.connect();
  try { await admin.query('CREATE DATABASE "pingo_hotel_inventory_test"'); }
  finally { await admin.end(); }
  const target = pg.getPgClient(database, "127.0.0.1");
  await target.connect();
  try {
    const { rows } = await target.query("SELECT current_database() AS database, inet_server_port() AS port, host(inet_server_addr()) AS address");
    assert.deepEqual(rows[0], { database, port, address: "127.0.0.1" });
  } finally { await target.end(); }
  console.log(JSON.stringify({ stage: "fresh_disposable_postgres", database, port, runDirectory, providers: false }));
  // This explicit config imports no dotenv and Prisma suppresses automatic .env
  // loading when a config is present. The CLI does not generate a shared client.
  await run(process.execPath, [join(repository, "node_modules/prisma/build/index.js"), "migrate", "deploy", "--config", configFile], "migrations.log", true);
  const migrationOutput = await readFile(join(runDirectory, "migrations.log"), "utf8");
  assert.ok(/skipping environment variable loading/i.test(migrationOutput), "Prisma must not load repository .env files");
  await run(process.execPath, ["--import", "tsx", "--test", "--test-concurrency=1",
    "tests/hotel-inventory-test-guard.test.ts", "tests/hotel-inventory.database.test.ts",
    "tests/hotel-stay-changes.database.test.ts",
    "tests/hotel-stay-proposals.database.test.ts", "src/routes/hotel-stay-proposals.routes.test.ts",
    "src/hotel-inventory/configuration.test.ts", "src/hotel-inventory/booking-state.test.ts",
    "src/hotel-inventory/isolation.test.ts"], "inventory-tests.log");
  await run(process.execPath, [join(repository, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.hotel-inventory-persistence.json"], "inventory-types.log", true);
  await run(process.execPath, [join(repository, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.hotel-stay-changes.json"], "stay-change-types.log", true);
  await run(process.execPath, [join(repository, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.hotel-stay-proposals.json"], "stay-proposal-types.log", true);
  console.log(JSON.stringify({ result: "PASS", runDirectory }));
} catch (error) {
  console.error(redact(error instanceof Error ? error.message : error));
  process.exitCode = 1;
} finally {
  await pg.stop();
  console.log("Disposable hotel inventory PostgreSQL stopped.");
}
