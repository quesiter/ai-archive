-- The old writer locks its document before changing postings. Hold that same
-- boundary while packing the existing rows and switching to the new layout.
LOCK TABLE conversation_search_documents, conversation_search_terms IN SHARE MODE;
--> statement-breakpoint
CREATE TABLE conversation_search_term_buckets (
  conversation_id uuid NOT NULL REFERENCES conversation_search_documents(conversation_id) ON DELETE CASCADE,
  bucket smallint NOT NULL CHECK (bucket BETWEEN 0 AND 31),
  terms text[] COLLATE "C" NOT NULL,
  PRIMARY KEY (conversation_id, bucket)
);
--> statement-breakpoint
-- Group one conversation at a time using the old conversation_id index.
-- In UTF-8 ascii(text) returns the first Unicode code point, including Han
-- characters outside the BMP. Capture and query routing use this same rule.
INSERT INTO conversation_search_term_buckets(conversation_id, bucket, terms)
SELECT doc.conversation_id, packed.bucket, packed.terms
FROM conversation_search_documents doc
CROSS JOIN LATERAL (
  SELECT (ascii(term) % 32)::smallint AS bucket, array_agg(term ORDER BY term COLLATE "C") AS terms
  FROM conversation_search_terms WHERE conversation_id = doc.conversation_id GROUP BY 1
) packed;
--> statement-breakpoint
CREATE INDEX conversation_search_term_buckets_gin_idx ON conversation_search_term_buckets USING gin(terms);
--> statement-breakpoint
ANALYZE conversation_search_term_buckets;
--> statement-breakpoint
DROP TABLE conversation_search_terms;
