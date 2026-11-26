import { resolve } from "node:path";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { provisionSemanticSearch } from "./services/semantic-search.js";
import { closeDatabase, db } from "./db.js";
import { backfillSearchDocumentTerms } from "./services/search-documents.js";
import { backfillArchiveReadModels } from "./services/archive-read-models.js";
import { backfillMessageFingerprints } from "./services/message-fingerprints.js";

const migrationsFolder = resolve(process.cwd(), "migrations");

await migrate(db, { migrationsFolder });
await backfillMessageFingerprints();
await provisionSemanticSearch();
await backfillArchiveReadModels();
await backfillSearchDocumentTerms();
await closeDatabase();
console.log("Database migrations completed.");
