import { describe, expect, it } from "vitest";
import { parseReleaseNotes, releaseNotes } from "./release-notes.js";

describe("parseReleaseNotes", () => {
  it("keeps releases in source order and separates version metadata", () => {
    const notes = parseReleaseNotes(`# 变更历史

## 2026-08-22 V2.0.0：当前版本

- 第一项

## 2026-08-17 V1.9.0：上一版本

- 第二项
`);

    expect(notes).toEqual([
      {
        date: "2026-08-22",
        version: "V2.0.0",
        title: "当前版本",
        body: "- 第一项",
      },
      {
        date: "2026-08-17",
        version: "V1.9.0",
        title: "上一版本",
        body: "- 第二项",
      },
    ]);
  });

  it("supports legacy headings without a description", () => {
    expect(parseReleaseNotes("## 2026-07-24 v14 及更早\n\n- 初始能力")[0]).toMatchObject({
      version: "v14 及更早",
      title: "",
    });
  });

  it("keeps one group per day and retains all merged update topics", () => {
    expect(new Set(releaseNotes.map(note=>note.date)).size).toBe(releaseNotes.length);
    expect(releaseNotes[0]).toMatchObject({date:"2026-12-30",version:"V2.9.2",title:"Windows 桌面客户端会话标题与自动迁移修复"});
    expect(releaseNotes[0]!.body).toContain("计划任务");
    expect(releaseNotes[1]).toMatchObject({date:"2026-12-29",version:"V2.9.0",title:"知言归藏英文名改为 ChatArchive"});
    for (const topic of ["chatarchive-sync", "CHATARCHIVE_", "V2.8.9", "0049", "重复主键", "V2.8.8", "相对链接", "银行卡号", "根会话", "V2.8.7", "最近确认日期", "用户原话", "当日暂缓", "明确终止", "0048"]) {
      expect(releaseNotes[1]!.body).toContain(topic);
    }
    expect(releaseNotes[2]).toMatchObject({date:"2026-12-27",version:"V2.8.6",title:"自动分类、标签归属与报告修复"});
    for (const topic of ["自动标签", "同名项目", "定时报告", "V2.8.5", "ZIP 导入", "当前账号", "TypeScript", "V2.8.4", "SHA-256", "512 MiB"]) {
      expect(releaseNotes[2]!.body).toContain(topic);
    }
    expect(releaseNotes[3]).toMatchObject({date:"2026-12-26",version:"V2.8.3",title:"Codex 文件归档与近六个月补采"});
    expect(releaseNotes[4]).toMatchObject({date:"2026-12-23",version:"V2.8.1",title:"附件采集、补传与服务器核验"});
    const decemberEighth = releaseNotes.find(note => note.date === "2026-12-08");
    expect(decemberEighth).toMatchObject({date:"2026-12-08",version:"V2.7.1",title:"家庭多用户隔离与 MCP 接入体验"});
    for (const topic of ["只读密钥表单", "默认使用简体中文", "家庭多用户账户", "加密只读 API", "产品演进"]) expect(decemberEighth?.body).toContain(topic);
    const decemberSecond = releaseNotes.find(note => note.date === "2026-12-02")!;
    expect(decemberSecond).toMatchObject({version:"V2.6.3",title:"归档主备入口与登录按钮"});
    const novemberThirtieth = releaseNotes.find(note => note.date === "2026-11-30")!;
    expect(novemberThirtieth).toMatchObject({version:"V2.6.0",title:"项目整理任务刷新修复"});
    for (const topic of ["立即刷新", "45 秒", "隐藏标签页", "窄屏"]) expect(novemberThirtieth.body).toContain(topic);
    const novemberTwentySeventh = releaseNotes.find(note => note.date === "2026-11-27")!;
    expect(novemberTwentySeventh).toMatchObject({version:"V2.5.9",title:"界面体验与大规模归档性能优化"});
    for (const topic of ["七个指标排成单行", "0037", "按需请求"]) expect(novemberTwentySeventh.body).toContain(topic);
    const novemberTwentySixth = releaseNotes.find(note => note.date === "2026-11-26")!;
    expect(novemberTwentySixth).toMatchObject({version:"V2.5.8",title:"Google Antigravity 本地会话采集"});
    for (const topic of ["Antigravity", "SQLite", "WAL", "部分归档"]) expect(novemberTwentySixth.body).toContain(topic);
    const novemberTwentyFirst = releaseNotes.find(note=>note.date === "2026-11-21")!;
    expect(novemberTwentyFirst).toMatchObject({version:"V2.5.7",title:"会话列表、增量采集与消息检索"});
    for (const topic of ["采集", "消息级检索", "备份", "0035"]) expect(novemberTwentyFirst.body).toContain(topic);
    const novemberEighteenth = releaseNotes.find(note => note.date === "2026-11-18")!;
    for (const topic of ["自动填充", "dialog"]) expect(novemberEighteenth.body).toContain(topic);
    const novemberThird = releaseNotes.find(note => note.date === "2026-11-03")!;
    expect(novemberThird).toMatchObject({version:"V2.5.3",title:"项目合并范围与来源目录识别"});
    for (const topic of ["会话数", "来源工作目录", "workingDirectory", "0031"]) expect(novemberThird.body).toContain(topic);
    const november = releaseNotes.find(note=>note.date === "2026-11-01")!;
    expect(november).toMatchObject({version:"V2.5.2",title:"性能优化、采集适配与归档核验"});
    for (const topic of ["词条", "追加采集", "全文副本", "豆包", "Grok Build", "备份恢复", "Date"]) expect(november.body).toContain(topic);
    expect(releaseNotes.filter(note=>note.date === "2026-11-01")).toHaveLength(1);
    expect(november.body).not.toMatch(/V2\.4\.(?:9|10|11)\b/);
    const october = releaseNotes.find(note=>note.date === "2026-10-26")!;
    expect(october.version).toBe("V2.4.8");
    for (const topic of ["Retry-After", "不自动重放", "设备上报版本", "项目分类证据策略"]) expect(october.body).toContain(topic);
    const performance = releaseNotes.find(note=>note.date === "2026-10-25")!;
    expect(performance).toMatchObject({version:"V2.4.7",title:"性能与稳定性完善"});
    expect(performance.body).toContain("Chokidar 4"); expect(performance.body).toContain("可用内存");
    const recapture = releaseNotes.find(note=>note.date === "2026-10-08")!;
    expect(recapture.body).toContain("0025_recapture_jobs"); expect(recapture.body).toContain("逐条重新读取原会话");
    const merged = releaseNotes.find(note=>note.date === "2026-10-07")!;
    expect(merged.version).toBe("V2.4.3"); expect(merged.body).toContain("三端组件统一更新");
    expect(releaseNotes.find(note=>note.date === "2026-09-19")?.version).toBe("V2.4.0");
  });
});
