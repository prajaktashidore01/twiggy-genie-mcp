// Renders the small amount of markdown Genie uses (paragraphs, lists, **bold**, *italic*, `code`, tables) as
// React elements, without injecting HTML.
import { Fragment, type ReactNode } from "react";

// The only link Genie's text can become: a group order's share page. The address is rebuilt from
// the code, so it always opens this site; any other URL (say, from restaurant text) stays plain text.
const GROUP_LINK = /^(?:\[([^\]]+)\]\()?(https?:\/\/[^\s)*`]+\/group\/([A-Z0-9]{6}))\)?$/;
const TOKENS = /(\[[^\]\n]+\]\(https?:\/\/[^\s)*`]+\/group\/[A-Z0-9]{6}\)|https?:\/\/[^\s)*`]+\/group\/[A-Z0-9]{6}(?![A-Za-z0-9])|`[^`\n]+`|\*\*[^*]+\*\*|\*[^\s*](?:[^*]*[^\s*])?\*)/g;

function inline(text: string): ReactNode[] {
  // *italic* needs a letter right inside both stars, so "2 * 3 * 4" stays as it is.
  return text.split(TOKENS).map((part, i) => {
    const link = GROUP_LINK.exec(part.replace(/^`(.*)`$/, "$1"));
    if (link)
      return (
        <a key={i} href={`/group/${link[3]}`} target="_blank" rel="noopener">
          {link[1] ?? link[2]}
        </a>
      );
    if (part.length > 2 && part.startsWith("`") && part.endsWith("`")) return <code key={i}>{part.slice(1, -1)}</code>;
    if (part.length > 4 && part.startsWith("**") && part.endsWith("**")) return <strong key={i}>{inline(part.slice(2, -2))}</strong>;
    if (part.length > 2 && part.startsWith("*") && part.endsWith("*")) return <em key={i}>{inline(part.slice(1, -1))}</em>;
    return <Fragment key={i}>{part}</Fragment>;
  });
}

const cells = (line: string) =>
  line
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
const isTableLine = (line: string) => line.startsWith("|") && line.indexOf("|", 1) > 0;
const isSeparator = (line: string) => /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/.test(line);

/**
 * A model sometimes writes a whole table on one line ("| a | b | |---|---| | 1 | 2 |").
 * Rebuild the rows by column count: the header has n cells, then each row boundary
 * leaves one empty cell ("| |"), so the cells come in steps of n + 1.
 */
export function splitInlineTable(line: string): string[] {
  if (!line.startsWith("|") || !/\|\s*:?-{3,}/.test(line)) return [line];
  const parts = line.split("|").map((c) => c.trim());
  if (parts[0] === "") parts.shift();
  if (parts.at(-1) === "") parts.pop();
  const firstDash = parts.findIndex((c) => /^:?-{2,}:?$/.test(c));
  const n = firstDash - 1;
  if (n < 1 || parts[n] !== "") return [line]; // not the one-line shape
  const rows: string[] = [];
  for (let i = 0; i < parts.length; i += n + 1) {
    const row = parts.slice(i, i + n);
    if (i + n < parts.length && parts[i + n] !== "") return [line];
    rows.push(`| ${row.join(" | ")} |`);
  }
  return rows;
}

export function Prose({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  let paragraph: string[] = [];
  let table: string[][] = [];

  const flushParagraph = () => {
    if (paragraph.length) blocks.push(<p key={blocks.length}>{inline(paragraph.join(" "))}</p>);
    paragraph = [];
  };
  const flushList = () => {
    if (!list) return;
    const items = list.items.map((item, i) => <li key={i}>{inline(item)}</li>);
    blocks.push(list.ordered ? <ol key={blocks.length}>{items}</ol> : <ul key={blocks.length}>{items}</ul>);
    list = null;
  };
  const flushTable = () => {
    if (!table.length) return;
    const [head, ...body] = table;
    const width = Math.max(...table.map((r) => r.length));
    blocks.push(
      <div className="table-wrap" key={blocks.length}>
        <table>
          <thead>
            <tr>
              {Array.from({ length: width }, (_, i) => (
                <th key={i} scope="col">
                  {inline(head[i] ?? "")}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {body.map((row, r) => (
              <tr key={r}>
                {Array.from({ length: width }, (_, i) => (
                  <td key={i}>{inline(row[i] ?? "")}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>,
    );
    table = [];
  };

  const lines = text.split("\n").flatMap((raw) => splitInlineTable(raw.trim()));
  for (const line of lines) {
    if (isTableLine(line)) {
      flushParagraph();
      flushList();
      if (!isSeparator(line)) table.push(cells(line));
      continue;
    }
    flushTable();
    const bullet = /^[-*•]\s+(.*)$/.exec(line);
    const numbered = /^\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || numbered) {
      flushParagraph();
      const ordered = Boolean(numbered);
      if (!list || list.ordered !== ordered) {
        flushList();
        list = { ordered, items: [] };
      }
      list.items.push((bullet ?? numbered)![1]);
    } else if (!line) {
      flushParagraph();
      flushList();
    } else {
      flushList();
      paragraph.push(line.replace(/^#+\s*/, ""));
    }
  }
  flushParagraph();
  flushList();
  flushTable();
  return <div className="prose">{blocks}</div>;
}
