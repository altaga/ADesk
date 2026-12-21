import assert from "node:assert/strict";
import { test } from "node:test";

import { markdownToAdf } from "../src/a2a/adf.ts";

test("reports become headings, lists, marks and code instead of raw Markdown", () => {
  const doc = markdownToAdf("## Finding\n\n- **Kiosk** is `stopped`\n- second\n1. first\n```diff\n-a\n+b\n```\nBye");
  assert.deepEqual(doc.content!.map((node) => node.type), ["heading", "bulletList", "orderedList", "codeBlock", "paragraph"]);
  assert.equal(doc.content![1].content!.length, 2);
  assert.deepEqual(doc.content![1].content![0].content![0].content!.map((node) => [node.text, node.marks?.[0].type]), [
    ["Kiosk", "strong"],
    [" is ", undefined],
    ["stopped", "code"],
  ]);
  assert.equal(doc.content![3].content![0].text, "-a\n+b");
});

test("odd input never yields an empty text node, which Jira rejects", () => {
  for (const input of ["", "\n\n", "```\n```", "****", "``", "**", "- ", "```js\nunclosed", "# "]) {
    assert.doesNotMatch(JSON.stringify(markdownToAdf(input)), /"text":""|"content":\[\](?=.*"type":"(paragraph|heading)")/);
  }
});
