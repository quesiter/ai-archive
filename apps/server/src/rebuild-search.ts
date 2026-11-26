import { closeDatabase } from "./db.js";
import { rebuildConversationSearchChunks } from "./services/search-chunks.js";

try {
  const count = await rebuildConversationSearchChunks();
  console.log(`Rebuilt ${count} search chunks and their Chinese search terms.`);
} finally {
  await closeDatabase();
}
