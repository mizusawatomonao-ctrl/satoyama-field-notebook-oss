import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Regression guard: the site-edit route must be reachable from the site
 * detail page (Phase 3.5 shipped the route without a visible link).
 */
describe("site detail page", () => {
  it("links to /sites/[id]/edit", () => {
    const source = readFileSync(path.join(__dirname, "page.tsx"), "utf8");
    expect(source).toContain("/sites/${site.id}/edit");
    expect(source).toContain("サイトを編集");
  });

  it("makes the existing location form easy to find", () => {
    const source = readFileSync(path.join(__dirname, "page.tsx"), "utf8");
    expect(source).toContain(
      "<summary className={`${secondaryButtonClass} cursor-pointer list-none`}>",
    );
    expect(source).toContain("地点を追加");
    expect(source).toContain("<LocationForm siteId={site.id} options={options} />");
  });
});
