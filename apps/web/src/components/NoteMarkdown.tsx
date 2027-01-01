import { Fragment, type ReactNode } from "react";

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokenRe =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|(?<![a-zA-Z0-9*])\*[^*\s](?:[^*\n]*[^*\s])?\*(?![a-zA-Z0-9*]))/g;
  let lastIndex = 0;
  let idx = 0;

  for (const match of text.matchAll(tokenRe)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      nodes.push(text.slice(lastIndex, start));
    }
    const raw = match[0];
    if (raw.startsWith("`") && raw.endsWith("`")) {
      nodes.push(<code key={`${keyPrefix}-c-${idx}`}>{raw.slice(1, -1)}</code>);
    } else if (raw.startsWith("**") && raw.endsWith("**")) {
      nodes.push(<strong key={`${keyPrefix}-b-${idx}`}>{raw.slice(2, -2)}</strong>);
    } else if (raw.startsWith("*") && raw.endsWith("*")) {
      nodes.push(<em key={`${keyPrefix}-i-${idx}`}>{raw.slice(1, -1)}</em>);
    } else {
      nodes.push(raw);
    }
    idx += 1;
    lastIndex = start + raw.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

export function NoteMarkdown({ markdown }: { markdown: string }) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let listItems: string[] = [];

  function flushList(keyBase: string) {
    if (listItems.length === 0) return;
    blocks.push(
      <ul key={keyBase}>
        {listItems.map((item, i) => (
          <li key={`${keyBase}-${i}`}>{renderInline(item, `${keyBase}-${i}`)}</li>
        ))}
      </ul>,
    );
    listItems = [];
  }

  lines.forEach((line, i) => {
    const bulletMatch = /^[-*]\s+(.*)$/.exec(line);
    if (bulletMatch) {
      listItems.push(bulletMatch[1] ?? "");
      return;
    }
    flushList(`ul-${i}`);
    if (line.trim() === "") {
      blocks.push(<div className="note-gap" key={`gap-${i}`} />);
    } else {
      blocks.push(
        <p key={`p-${i}`}>
          <Fragment>{renderInline(line, `p-${i}`)}</Fragment>
        </p>,
      );
    }
  });
  flushList("ul-end");

  return <div className="block-note-body">{blocks}</div>;
}
