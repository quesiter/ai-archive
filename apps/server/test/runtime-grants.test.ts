import { describe, expect, it } from "vitest";
import { validateRuntimeUrl } from "../src/services/runtime-grants.js";

const owner = "postgres://owner:example@postgres:5432/archive";
const runtime = "postgres://archive_runtime:separate@postgres:5432/archive";

describe("migration and runtime credentials", () => {
  it("accepts a separate runtime login on the migration database", () => {
    expect(() => validateRuntimeUrl(owner, runtime)).not.toThrow();
  });

  it.each([
    owner,
    runtime.replace("separate", ""),
    runtime.replace("separate", "%65xample"),
    runtime.replace("@postgres", "@other"),
    runtime.replace("/archive", "/other"),
    runtime + "?options=override",
    runtime + "#fragment",
  ])("rejects mismatched or ambiguous configuration %#", url => {
    expect(() => validateRuntimeUrl(owner, url)).toThrow(/ARCHIVE_RUNTIME_DATABASE_URL/);
  });
});
