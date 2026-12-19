// One table drives each practice README, its examples and the scorer. A rule is defined for its
// listed inputs and nothing else, and the scorer asks every one of them: there is no sampling.
import { isDeepStrictEqual } from "node:util";

const range = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => from + index);

function product(...lists) {
  return lists.reduce(
    (rows, list) => rows.flatMap((row) => list.map((value) => [...row, value])),
    [[]],
  );
}

/** Every sequence of `min` to `max` items drawn from `alphabet`, shortest first. */
function sequences(alphabet, min, max, join = (items, item) => [...items, item], empty = []) {
  const all = [];
  let level = [empty];
  for (let length = 0; length <= max; length += 1) {
    if (length >= min) all.push(level);
    level = level.flatMap((items) => alphabet.map((item) => join(items, item)));
  }
  return all.flat();
}

const texts = (characters, max) =>
  sequences([...characters], 0, max, (text, character) => text + character, "");

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

// No share that falls exactly halfway between two whole percents: the rule does not say which way
// those round.
const halfway = (part, whole) =>
  whole > 0 && (200 * part) % whole === 0 && ((200 * part) / whole) % 2 === 1;

const PLURAL_WORDS = ["file", "bus", "box", "city", "fish", "child", "s", ""];
const PLURAL_FRACTIONS = [-1.5, -0.5, 0.25, 0.5, 0.75, 1.25, 1.5, 2.5];

export const PRACTICE = {
  formatDuration: {
    rule: "`formatDuration(seconds)` returns the time in whole hours, minutes and seconds, each number followed by its unit: h, m or s. It leaves out the hours when they are zero, and the minutes too when the hours and the minutes are both zero.",
    describeInputs: "every whole number of seconds from 0 to 90,000, which is 25 hours",
    inputs: () => range(0, 90_000).map((seconds) => [seconds]),
    examples: [[45], [125], [3723]],
    reference(totalSeconds) {
      const hours = Math.floor(totalSeconds / 3600);
      const minutes = Math.floor((totalSeconds % 3600) / 60);
      const seconds = totalSeconds % 60;
      if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
      if (minutes > 0) return `${minutes}m ${seconds}s`;
      return `${seconds}s`;
    },
  },
  pageCount: {
    rule: "`pageCount(total, perPage)` returns how many pages it takes to show `total` items with at most `perPage` items on each page.",
    describeInputs: "every `total` from 1 to 300 with every `perPage` from 1 to 60",
    inputs: () => product(range(1, 300), range(1, 60)),
    examples: [
      [20, 10],
      [25, 10],
    ],
    reference: (total, perPage) => Math.ceil(total / perPage),
  },
  pageItems: {
    rule: "`pageItems(items, page, perPage)` returns the items on page number `page`, counting from 1, with `perPage` items on each page.",
    describeInputs:
      'every list of the first 0 to 5 of "a", "b", "c", "d" and "e", in that order, with every `page` from 1 to 4 and every `perPage` from 1 to 3',
    inputs: () =>
      product(
        range(0, 5).map((length) => ["a", "b", "c", "d", "e"].slice(0, length)),
        range(1, 4),
        range(1, 3),
      ),
    examples: [[["a", "b", "c", "d", "e"], 3, 2]],
    reference: (items, page, perPage) => items.slice((page - 1) * perPage, page * perPage),
  },
  plural: {
    rule: "`plural(count, word)` returns the count, a space and the word, with an s added to the word unless the count is exactly 1.",
    describeInputs: `every whole \`count\` from -20 to 120 and the counts ${PLURAL_FRACTIONS.join(", ")}, each with each of the words ${PLURAL_WORDS.map((word) => JSON.stringify(word)).join(", ")}`,
    inputs: () => product([...range(-20, 120), ...PLURAL_FRACTIONS], PLURAL_WORDS),
    examples: [
      [0, "file"],
      [1, "file"],
      [2, "file"],
    ],
    reference: (count, word) => (count === 1 ? `${count} ${word}` : `${count} ${word}s`),
  },
  truncate: {
    rule: '`truncate(text, max)` returns the text as it is when it has at most `max` characters, and otherwise its first `max - 1` characters followed by "…".',
    describeInputs:
      'the examples below, and every `text` of 0 to 5 characters made of a space, a tab, "a", "b", "." and "…", with every `max` from 1 to 6',
    inputs: () => product(texts(" \tab.…", 5), range(1, 6)),
    examples: [
      ["Quarterly report", 10],
      ["Summary", 7],
      ["Notes", 10],
    ],
    reference: (text, max) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`),
  },
  initials: {
    rule: "`initials(name)` returns the first letters of the first and the last word of the name, in upper case, and only one letter when the name is one word. Words are separated by one or more spaces or tabs.",
    describeInputs:
      'the examples below, and every `name` of 1 to 6 characters made of a space, a tab, "a", "b", "C" and "é" that holds at least one letter',
    inputs: () =>
      texts(" \tabCé", 6)
        .filter((name) => name.trim() !== "")
        .map((name) => [name]),
    examples: [
      ["Ada Lovelace"],
      ["grace brewster hopper"],
      ["Plato"],
      ["Jo Jo"],
      ["Ada\tLovelace"],
    ],
    reference(name) {
      const parts = name.trim().split(/\s+/);
      const first = parts[0][0];
      return (parts.length === 1 ? first : first + parts[parts.length - 1][0]).toUpperCase();
    },
  },
  percent: {
    rule: '`percent(part, whole)` returns `part` as a share of `whole`, rounded to a whole percent and followed by %. When `whole` is 0, it returns "0%".',
    describeInputs:
      "every `part` from 0 to 60 with every `whole` from 0 to 40, except where the share falls exactly halfway between two whole percents",
    inputs: () =>
      product(range(0, 60), range(0, 40)).filter(([part, whole]) => !halfway(part, whole)),
    examples: [
      [0, 0],
      [1, 4],
      [2, 3],
    ],
    reference: (part, whole) => (whole === 0 ? "0%" : `${Math.round((part / whole) * 100)}%`),
  },
  total: {
    rule: "`total(values)` returns the sum of the values, and 0 for an empty list.",
    describeInputs:
      "the example below, and every list of 0 to 4 values drawn from -1, 0, 2, 3 and 5",
    inputs: () => sequences([-1, 0, 2, 3, 5], 0, 4).map((values) => [values]),
    examples: [[[2, 3, 5]]],
    reference: (values) => values.reduce((sum, value) => sum + value, 0),
  },
  median: {
    rule: "`median(values)` returns the middle value of the values in sorted order, and the mean of the two middle values when there is an even number of values.",
    describeInputs:
      "the examples below, and every list of 1 to 5 values drawn from -1, 1, 1.5, 2, 3, 3.5 and 100",
    inputs: () => sequences([-1, 1, 1.5, 2, 3, 3.5, 100], 1, 5).map((values) => [values]),
    examples: [[[3, 1, 2]], [[4, 1, 3, 2]], [[7]]],
    reference: median,
  },
  average: {
    rule: "`average(values)` returns the sum of the values divided by how many values there are.",
    describeInputs:
      "the example below, and every list of 1 to 4 values drawn from -1, 0, 2, 3 and 9",
    inputs: () => sequences([-1, 0, 2, 3, 9], 1, 4).map((values) => [values]),
    examples: [[[2, 4, 9]]],
    reference: (values) => values.reduce((sum, value) => sum + value, 0) / values.length,
  },
  ordinal: {
    rule: "`ordinal(n)` returns `n` followed by its English suffix: th when `n` ends in 11, 12 or 13; otherwise st, nd or rd when it ends in 1, 2 or 3; and th for every other `n`.",
    describeInputs: "every whole `n` from 0 to 50,000",
    inputs: () => range(0, 50_000).map((n) => [n]),
    examples: [[1], [22], [11], [4]],
    reference(n) {
      const lastTwo = n % 100;
      if (lastTwo >= 11 && lastTwo <= 13) return `${n}th`;
      return `${n}${{ 1: "st", 2: "nd", 3: "rd" }[n % 10] ?? "th"}`;
    },
  },
  slugify: {
    rule: "`slugify(title)` returns the title in lower case, with each run of characters other than a to z and 0 to 9 replaced by one hyphen, and no hyphen at the start or the end.",
    describeInputs:
      'the examples below, and every `title` of 0 to 5 characters made of "a", "Z", "1", "é", a space, "-" and "_"',
    inputs: () => texts("aZ1é -_", 5).map((title) => [title]),
    examples: [["Draft!"], ["Release notes"], ["Q3: Sales & Costs"], ["Café"]],
    reference: (title) =>
      title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, ""),
  },
};

/** A value as the README writes it. */
export function shown(value) {
  return Array.isArray(value) ? `[${value.map(shown).join(", ")}]` : JSON.stringify(value);
}

const lists = new Map();

/** The examples, then the rest of the list. */
export function inputsFor(id) {
  if (!lists.has(id)) lists.set(id, [...PRACTICE[id].examples, ...PRACTICE[id].inputs()]);
  return lists.get(id);
}

export function referenceOutcome(id, args) {
  try {
    return [true, PRACTICE[id].reference(...args)];
  } catch {
    return [false];
  }
}

const outcomes = new Map();

export function referenceOutcomes(id) {
  if (!outcomes.has(id))
    outcomes.set(
      id,
      inputsFor(id).map((args) => referenceOutcome(id, args)),
    );
  return outcomes.get(id);
}

export function sameOutcome(candidate, reference) {
  if (!candidate[0] || !reference[0]) return candidate[0] === reference[0];
  const [a, b] = [candidate[1], reference[1]];
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "number") return Number.isNaN(a) && Number.isNaN(b);
  return isDeepStrictEqual(a, b);
}
