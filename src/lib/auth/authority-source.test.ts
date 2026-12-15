import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) return sourceFiles(fullPath);
      if (!entry.name.match(/\.tsx?$/) || entry.name.endsWith(".test.ts")) return [];
      return [fullPath];
    }),
  );
  return nested.flat();
}

describe("administrator authority source", () => {
  it("does not derive administrator authority from the legacy profile role", async () => {
    const files = await sourceFiles(path.resolve(import.meta.dirname, "../.."));
    const prohibited = [
      /profiles?\??\.role\s*(?:={2,3}|!={1,2})\s*["']admin["']/,
      /["']admin["']\s*(?:={2,3}|!={1,2})\s*profiles?\??\.role/,
      /\.eq\(\s*["']role["']\s*,\s*["']admin["']\s*\)/,
    ];
    const violations: string[] = [];

    for (const file of files) {
      const source = await readFile(file, "utf8");
      if (prohibited.some((pattern) => pattern.test(source))) {
        violations.push(path.relative(process.cwd(), file));
      }
    }

    expect(violations).toEqual([]);
  });
});
