/**
 * Blanks comments, and string and template text unless `keepStrings`, keeping every character's
 * position so a match in the result points at the same place in the source. Prose is never
 * mistaken for code, and a quote inside a comment never starts a string.
 */
export function stripCommentsAndStrings(source, { keepStrings = false } = {}) {
  const text = (ch) => (keepStrings || ch === "\n" ? ch : " ");
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      if (i < source.length) {
        out += "  ";
        i += 2;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += text(ch);
      i += 1;
      // JS/TS single- and double-quoted strings cannot span an unescaped newline; stopping at \n
      // prevents apostrophes in JSX text (e.g. "Don't") from swallowing subsequent code.
      while (i < source.length && source[i] !== quote && source[i] !== "\n") {
        if (source[i] === "\\" && source[i + 1] !== "\n") {
          out += text(source[i]) + text(source[i + 1]);
          i += 2;
          continue;
        }
        out += text(source[i]);
        i += 1;
      }
      if (i < source.length && source[i] === quote) {
        out += text(quote);
        i += 1;
      }
      continue;
    }
    if (ch === "`") {
      // Blank template literal text while keeping `${ ... }` expressions intact.
      out += text(ch);
      i += 1;
      while (i < source.length && source[i] !== "`") {
        if (source[i] === "\\") {
          out += text(source[i]) + text(source[i + 1] ?? "");
          i += 2;
          continue;
        }
        if (source[i] === "$" && source[i + 1] === "{") {
          out += text("$") + text("{");
          i += 2;
          let depth = 1;
          while (i < source.length && depth > 0) {
            if (source[i] === "{") depth += 1;
            else if (source[i] === "}") depth -= 1;
            out += depth === 0 ? text("}") : source[i];
            i += 1;
          }
          continue;
        }
        out += text(source[i]);
        i += 1;
      }
      if (i < source.length) {
        out += text("`");
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}
