import stringWidth from "string-width";

export const SIDEBAR_WIDTH = 18;
export const PROFILE_LIST_TOP = 2;
export const LIST_TOP = 3;
export const FOOTER_ROWS = 3;

export function fit(text: string, width: number) {
  let out = "",
    used = 0;
  for (const c of text.replace(/[\u0000-\u001f\u007f]/g, " ")) {
    const w = c.charCodeAt(0) < 128 ? 1 : stringWidth(c);
    if (used + w > width) break;
    out += c;
    used += w;
  }
  return out + " ".repeat(Math.max(0, width - used));
}

export function wrapLines(lines: string[], width: number) {
  const wrapped: string[] = [];
  for (const line of lines) {
    let current = "",
      used = 0;
    for (const c of line) {
      const w = c.charCodeAt(0) < 128 ? 1 : stringWidth(c);
      if (used + w > width) {
        wrapped.push(current);
        current = "";
        used = 0;
      }
      current += c;
      used += w;
    }
    wrapped.push(current);
  }
  return wrapped;
}

export function geometry(width: number, rows: number, clients: number, sidebarFocused: boolean) {
  const sidebar = width >= 110 || sidebarFocused ? SIDEBAR_WIDTH : 0;
  const main = Math.max(1, width - sidebar);
  const cell = main >= 88 ? 9 : 7;
  const columns = Math.max(1, Math.min(clients, Math.floor((main - 18) / cell)));
  return {
    sidebar,
    main,
    cell,
    columns,
    name: Math.max(4, main - columns * cell - 2),
    page: Math.max(1, rows - LIST_TOP - FOOTER_ROWS),
  };
}
