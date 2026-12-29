import { describe, expect, it } from "vitest";
import {
  normalizeWorkingDirectory,
  normalizedProjectDirectories,
  projectDirectoryIdentity,
} from "../src/services/project-merge-directories.js";

describe("source working-directory identity", () => {
  it("compares absolute Windows paths across slash style, casing and trailing separators", () => {
    expect(normalizeWorkingDirectory("F:\\AI_IDE\\Remote_codex\\")).toBe("f:/ai_ide/remote_codex");
    expect(projectDirectoryIdentity(
      { workingDirectories: ["F:\\AI_IDE\\Remote_codex", "f:/AI_IDE/Remote_codex/"] },
      { workingDirectories: ["f:/ai_ide/remote_codex/./"] },
    )).toBe("same");
    expect(normalizeWorkingDirectory("F:\\")).toBe("f:/");
    expect(normalizeWorkingDirectory("\\\\SERVER\\Share\\Repo\\")).toBe("//server/share/repo");
  });

  it("preserves POSIX path case while normalizing lexical dot segments", () => {
    expect(normalizeWorkingDirectory("/home/user/Repo/./src/../")).toBe("/home/user/Repo");
    expect(normalizeWorkingDirectory("/")).toBe("/");
    expect(projectDirectoryIdentity(
      { workingDirectories: ["/home/user/Repo"] },
      { workingDirectories: ["/home/user/repo"] },
    )).toBe("different");
  });

  it("requires absolute metadata rather than a basename, relative path or home shortcut", () => {
    for (const path of [undefined, null, "", "Remote_codex", "F:Remote_codex", "\\Remote_codex", "~/Remote_codex", "../Remote_codex", "F:\\Bad\u0000Path"]) {
      expect(normalizeWorkingDirectory(path)).toBeNull();
    }
    expect(projectDirectoryIdentity({}, { workingDirectories: ["F:\\AI_IDE\\Remote_codex"] })).toBe("unknown");
    expect(projectDirectoryIdentity({ workingDirectories: ["relative"] }, { workingDirectories: [] })).toBe("unknown");
  });

  it("requires equality of every known directory, without parent, basename or overlap matching", () => {
    const remote = "F:\\AI_IDE\\Remote_codex";
    const chatArchive = "F:\\AI_IDE\\ChatArchive";
    for (const different of [chatArchive, `${remote}\\subproject`, "G:\\AI_IDE\\Remote_codex", `${remote}_fork`]) {
      expect(projectDirectoryIdentity({ workingDirectories: [remote] }, { workingDirectories: [different] })).toBe("different");
    }
    expect(projectDirectoryIdentity({ workingDirectories: [remote] }, { workingDirectories: [remote, chatArchive] })).toBe("different");
    expect(projectDirectoryIdentity({ workingDirectories: [remote, chatArchive] }, { workingDirectories: [chatArchive, remote] })).toBe("same");
    expect(normalizedProjectDirectories({ workingDirectories: [remote, remote, "relative", chatArchive] })).toEqual(["f:/ai_ide/chatarchive", "f:/ai_ide/remote_codex"]);
  });
});
