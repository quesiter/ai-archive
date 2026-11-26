import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { Conversations } from "./pages/conversations.js";
import { AccountSecurity } from "./pages/settings.js";
import { ErrorBanner, Modal } from "./shared-ui.js";

describe("native web platform semantics", () => {
  it("renders closed native dialogs with unique title and description associations", () => {
    const html = renderToStaticMarkup(<>
      <Modal title="创建" description="填写名称" onClose={() => {}}><input name="name" /></Modal>
      <Modal title="合并" description="选择来源" onClose={() => {}}><button>取消</button></Modal>
    </>);
    expect(html.match(/<dialog /g)).toHaveLength(2);
    expect(html.match(/closedby="any"/g)).toHaveLength(2);
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain('aria-modal=');
    expect(html).not.toMatch(/<dialog[^>]*\sopen(?:=|\s|>)/);
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]);
    expect(new Set(ids).size).toBe(4);
    for (const attribute of ["aria-labelledby", "aria-describedby"]) {
      for (const match of html.matchAll(new RegExp(`${attribute}="([^"]+)"`, "g"))) {
        expect(ids).toContain(match[1]);
      }
    }
  });

  it("omits a dialog description reference when no description was supplied", () => {
    const html = renderToStaticMarkup(<Modal title="提示" onClose={() => {}}>正文</Modal>);
    expect(html).not.toContain("aria-describedby");
  });

  it("announces dynamic errors and omits empty banners", () => {
    expect(renderToStaticMarkup(<ErrorBanner message="连接失败" />)).toContain('role="alert"');
    expect(renderToStaticMarkup(<ErrorBanner message="" />)).toBe("");
  });

  it("distinguishes existing passwords, new passwords and one-time codes", () => {
    const html = renderToStaticMarkup(<AccountSecurity />);
    expect(html.match(/autoComplete="current-password"/g)).toHaveLength(2);
    expect(html.match(/autoComplete="new-password"/g)).toHaveLength(2);
    expect(html.match(/autoComplete="one-time-code"/g)).toHaveLength(2);
    for (const id of ["change-current-password", "change-new-password", "change-confirm-password", "change-password-totp", "reset-totp-password", "reset-totp-code"]) {
      expect(html).toContain(`for="${id}"`);
      expect(html).toContain(`id="${id}"`);
    }
  });

  it("provides a native search form with a visible submit action", () => {
    const html = renderToStaticMarkup(<MemoryRouter><Conversations /></MemoryRouter>);
    expect(html).toContain('role="search"');
    expect(html).toContain('type="search"');
    expect(html).toContain('name="q"');
    expect(html).toContain('for="conversation-search"');
    expect(html).toContain('<button type="submit">搜索</button>');
    expect(html).toContain('aria-expanded="false" aria-controls="conversation-extra-filters"');
    expect(html).toMatch(/<div id="conversation-extra-filters" hidden=""/);
    expect(html).not.toContain('aria-label="会话批量操作"');
  });
});
