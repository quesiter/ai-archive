import { describe, expect, it } from "vitest";
import { validateRuntimeUrl } from "../src/services/runtime-grants.js";

const owner = "postgres://owner:example@postgres:5432/chatarchive";
const runtime = "postgres://chatarchive_runtime:separate@postgres:5432/chatarchive";

describe("migration and runtime credentials", () => {
  it("accepts a separate runtime login on the migration database", () => {
    expect(() => validateRuntimeUrl(owner, runtime)).not.toThrow();
  });

  it.each([
    owner,
    runtime.replace("separate", ""),
    runtime.replace("separate", "%65xample"),
    runtime.replace("@postgres", "@other"),
    runtime.replace(":5432/chatarchive", ":5432/other"),
    runtime + "?options=override",
    runtime + "#fragment",
  ])("rejects mismatched or ambiguous configuration %#", url => {
    expect(() => validateRuntimeUrl(owner, url)).toThrow(/CHATARCHIVE_RUNTIME_DATABASE_URL/);
  });
});
