import { randomUUID } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { CleanupJobStatus } from "./test-record-cleanup";

it("describes a prior attachment cleanup alongside the later whole observation", () => {
  const observationId = randomUUID();
  const history = renderToStaticMarkup(
    [randomUUID(), undefined].map((mediaId) => {
      const requestId = randomUUID();
      return createElement(CleanupJobStatus, {
        key: requestId,
        history: true,
        job: { observationId, requestId, mediaId, status: "done", previewOnly: true },
      });
    }),
  );
  expect(history).toContain("この操作では、対象の表示用画像だけを整理しました。");
  expect(history).toContain("観察本文・ほかの添付・来歴・受領記録は整理対象に含めていません。");
  expect(history).not.toContain("ほかの添付・来歴・受領記録は残っています");
  expect(history).toContain("観察を通常の一覧から外しました。本文・来歴・受領記録は残っています。");
});
