/**
 * Turns the small Markdown subset of ADesk reports into Atlassian Document Format for Jira comments.
 * Same converter as apps/cloud/src/a2a/adf.ts: Forge bundles only what is inside this app folder.
 */

export interface AdfNode {
  type: string;
  attrs?: Record<string, unknown>;
  marks?: Array<{ type: string }>;
  text?: string;
  content?: AdfNode[];
}

function inline(text: string): AdfNode[] {
  const nodes: AdfNode[] = [];
  for (const part of text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/)) {
    if (!part) continue;
    if (part.length > 4 && part.startsWith("**") && part.endsWith("**")) {
      nodes.push({ type: "text", text: part.slice(2, -2), marks: [{ type: "strong" }] });
    } else if (part.length > 2 && part.startsWith("`") && part.endsWith("`")) {
      nodes.push({ type: "text", text: part.slice(1, -1), marks: [{ type: "code" }] });
    } else {
      nodes.push({ type: "text", text: part });
    }
  }
  return nodes;
}

/** Jira refuses a whole comment that holds one empty text node, so empty blocks are never emitted. */
export function markdownToAdf(markdown: string): AdfNode & { content: AdfNode[] } {
  const content: AdfNode[] = [];
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;

    const fence = line.match(/^\s*```(\w*)/);
    if (fence) {
      const code: string[] = [];
      for (i += 1; i < lines.length && !/^\s*```\s*$/.test(lines[i]); i += 1) code.push(lines[i]);
      const text = code.join("\n");
      if (text.trim()) {
        content.push({
          type: "codeBlock",
          attrs: fence[1] ? { language: fence[1] } : {},
          content: [{ type: "text", text }],
        });
      }
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      content.push({ type: "heading", attrs: { level: heading[1].length }, content: inline(heading[2]) });
      continue;
    }

    const item = line.match(/^\s*(?:([-*•])|\d+[.)])\s+(.+)$/);
    if (item) {
      const type = item[1] ? "bulletList" : "orderedList";
      const entry: AdfNode = { type: "listItem", content: [{ type: "paragraph", content: inline(item[2]) }] };
      const last = content.at(-1);
      if (last?.type === type) last.content!.push(entry);
      else content.push({ type, content: [entry] });
      continue;
    }

    content.push({ type: "paragraph", content: inline(line.trim()) });
  }
  return { type: "doc", content, ...{ version: 1 } };
}
