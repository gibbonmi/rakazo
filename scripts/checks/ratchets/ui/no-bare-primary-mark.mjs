export const message =
  "The purple fill (`primary`) does not read against a light surface, so it cannot mark a state on its own. A shape that says selected, current, checked or how far along gets the ring colour: add `ring-1 ring-ring` or `border-ring` beside `bg-primary`, or draw it with `bg-ring` / `var(--ring)`. A labelled fill (a button, a badge) is fine and stays in the baseline.";

export const include = [
  "apps/web/src/**/*.{tsx,css}",
  "packages/ui-web/src/**/*.{tsx,css}",
  "packages/chat-ui/src/**/*.css",
  "apps/desktop/src/**/*.css",
];

export const exclude = ["**/*.{test,spec}.*"];

// With or without a variant in front: `data-checked:bg-primary` marks a state too.
const CLASS = /(?<![\w/-])bg-primary(?![\w/-])/;
const EDGED = /\b(?:ring-ring|border-ring)\b/;
const CSS =
  /\b(?:background(?:-color)?|border(?:-color)?|accent-color|outline(?:-color)?)\s*:[^;]*var\(--primary\)/;

export function count(text) {
  return text
    .split("\n")
    .map((line, index) => ({ line: index + 1, text: line.trim() }))
    .filter(({ text: line }) => (CLASS.test(line) && !EDGED.test(line)) || CSS.test(line));
}
