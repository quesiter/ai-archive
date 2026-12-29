import { resolve } from "node:path";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { provisionSemanticSearch } from "./services/semantic-search.js";
import { closeDatabase, db } from "./db.js";
import { backfillSearchDocumentTerms } from "./services/search-documents.js";
import { backfillArchiveReadModels } from "./services/archive-read-models.js";
import { backfillMessageFingerprints } from "./services/message-fingerprints.js";
import { config } from "./config.js";
import { prepareRuntimeGrants, validateRuntimeUrl } from "./services/runtime-grants.js";

const migrationsFolder = resolve(process.cwd(), "migrations");

const runtime = process.env.CHATARCHIVE_RUNTIME_DATABASE_URL;
try {
  if (runtime) validateRuntimeUrl(config.DATABASE_URL, runtime);
  await migrate(db, { migrationsFolder });
  await backfillMessageFingerprints();
  await provisionSemanticSearch();
  await backfillArchiveReadModels();
  await backfillSearchDocumentTerms();
  if (runtime) await prepareRuntimeGrants(runtime);
} finally {
  await closeDatabase();
}
console.log("Database migrations completed.");
