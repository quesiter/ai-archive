import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { pruneMissingFiles, SyncStateStore } from "../src/sync-state.js";

it("replays acknowledged file cursors and metadata across a restart and compacts concurrent disjoint updates",async () => {
  const directory = await mkdtemp(join(tmpdir(),"chatarchive-sync-state-"));
  const path = join(directory,"state.json");
  try {
    await writeFile(path,JSON.stringify({ files:{old:"legacy"},codexHistoryLineageVersion:1 }));
    const first = new SyncStateStore<string>(path), second = new SyncStateStore<string>(path);
    await Promise.all([first.save({ files:{a:"first"} }),second.save({ files:{b:"second"} })]);
    await second.save({files:{old:null},metadata:{upgrade:true}});
    const restored = new SyncStateStore<string>(path);
    expect(await restored.load()).toEqual({files:{a:"first",b:"second"},codexHistoryLineageVersion:1,upgrade:true});
    await restored.compact(2,true);
    expect(JSON.parse(await readFile(path,"utf8")).files).toEqual({a:"first",b:"second"});
    expect(await readdir(`${path}.changes`)).toEqual([]);
    const files = {[path]:"exists",[join(directory,"gone")]:"obsolete"};
    expect(await pruneMissingFiles(files)).toEqual({[join(directory,"gone")]:null});
    expect(files).toEqual({[path]:"exists"});
  } finally { await rm(directory,{recursive:true,force:true}); }
});
