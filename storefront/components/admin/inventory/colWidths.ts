/* Fixed column widths for the History tables.

   The server says how many characters the widest entry of each column needs over EVERYTHING the filters match (not just the
   page on screen). Each column gets exactly that width (but never narrower than its heading), so the columns stay the same
   size from page to page and are only as wide as their content needs. */

const PAD = "1.5rem"; // the cell's left and right padding (px-3)

/** The CSS width of one column: `chars` characters of content (or the heading, if that is wider) plus the cell padding. */
export function colWidth(chars: number | undefined, label: string): string {
  const head = label.length + 4; // the heading plus its sort arrows
  return `calc(${Math.max(chars ?? 0, head) + 1}ch + ${PAD})`;
}

/** The width of the whole table: every column added up, so nothing is stretched past what it needs. */
export function tableWidth(cols: string[]): string {
  return `calc(${cols.map((c) => `(${c})`).join(" + ")})`;
}
