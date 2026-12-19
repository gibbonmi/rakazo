// Each generator gives only inputs where the README's rule decides the answer: whole seconds,
// at least one item and one item per page, ASCII text, and no percent that falls exactly halfway
// between two whole numbers.
import { isDeepStrictEqual } from "node:util";

export const INPUT_COUNT = 400;

/** mulberry32. */
function randomSource(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const int = (low, high) => low + Math.floor(next() * (high - low + 1));
  const pick = (list) => list[int(0, list.length - 1)];
  const text = (alphabet, length) =>
    Array.from({ length }, () => alphabet[int(0, alphabet.length - 1)]).join("");
  return { next, int, pick, text };
}

const LETTERS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const PRINTABLE = Array.from({ length: 95 }, (_, index) => String.fromCharCode(32 + index)).join(
  "",
);

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export const REFERENCES = {
  formatDuration: {
    reference(totalSeconds) {
      const hours = Math.floor(totalSeconds / 3600);
      const minutes = Math.floor((totalSeconds % 3600) / 60);
      const seconds = totalSeconds % 60;
      if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
      if (minutes > 0) return `${minutes}m ${seconds}s`;
      return `${seconds}s`;
    },
    boundaries: [
      0, 1, 45, 59, 60, 61, 119, 120, 125, 599, 600, 3599, 3600, 3601, 3660, 3723, 7200, 86399,
      86400, 90061,
    ].map((seconds) => [seconds]),
    generate(random) {
      const kind = random.int(0, 2);
      if (kind === 0) return [random.int(1, 59) * 60];
      if (kind === 1) return [random.int(1, 99) * 3600 + random.int(0, 59) * 60];
      return [random.int(0, 400000)];
    },
  },
  pageCount: {
    reference: (total, perPage) => Math.ceil(total / perPage),
    boundaries: [
      [1, 1],
      [1, 10],
      [5, 10],
      [10, 10],
      [11, 10],
      [20, 10],
      [25, 10],
      [30, 10],
      [6, 3],
      [7, 3],
      [99, 25],
      [100, 25],
      [101, 25],
    ],
    generate(random) {
      const perPage = random.int(1, 50);
      const exact = random.next() < 0.5;
      return [exact ? perPage * random.int(1, 40) : random.int(1, 2000), perPage];
    },
  },
  plural: {
    reference: (count, word) => (count === 1 ? `${count} ${word}` : `${count} ${word}s`),
    boundaries: [0, 1, 2, -1, -2, 0.5, 1.5, -0.5, 0.25, 2.75, 10, 1000].map((count) => [
      count,
      "file",
    ]),
    generate(random) {
      const whole = random.int(-50, 1000);
      const count = random.next() < 0.3 ? whole + random.pick([0.25, 0.5, 0.75]) : whole;
      return [count, random.pick(["file", "page", "item", "report", "row", "user"])];
    },
  },
  truncate: {
    reference: (text, max) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`),
    boundaries: [
      ["Summary", 7],
      ["Reports", 7],
      ["abc", 3],
      ["Quarterly", 9],
      ["Quarterly report", 10],
      ["Notes", 10],
      ["", 1],
      ["a", 1],
      ["ab", 1],
      ["ab cd", 4],
    ],
    generate(random) {
      // Words with one or two spaces between them, so the cut often falls next to a space.
      const words = Array.from({ length: random.int(0, 6) }, () =>
        random.text(`${LETTERS}0123456789,.!-`, random.int(1, 6)),
      );
      const text = words.join(random.pick([" ", "  "]));
      const max = random.pick([
        text.length,
        text.length,
        text.length - 1,
        text.length + 1,
        random.int(1, 35),
      ]);
      return [text, Math.max(1, max)];
    },
  },
  initials: {
    reference(name) {
      const parts = name.trim().split(/\s+/);
      const first = parts[0][0];
      return (parts.length === 1 ? first : first + parts[parts.length - 1][0]).toUpperCase();
    },
    boundaries: [
      "Plato",
      "Ada Lovelace",
      "grace brewster hopper",
      "Jo Jo",
      "Ada Ada",
      "jo jo jo",
      "Ann Mary Ann",
      "  Turing  ",
      "Ada  Lovelace",
    ].map((name) => [name]),
    generate(random) {
      const pool = [
        "Ada",
        "Lovelace",
        "grace",
        "brewster",
        "hopper",
        "Jo",
        "jo",
        "Plato",
        "alan",
        "Turing",
        "Mary",
        "Ann",
        "x",
      ];
      const words = Array.from({ length: random.int(1, 4) }, () => random.pick(pool));
      // Often the last word repeats the first, so a fix that compares the two words is caught.
      if (words.length > 1 && random.next() < 0.4) words[words.length - 1] = words[0];
      const gap = () => random.pick([" ", " ", "  "]);
      const edge = () => random.pick(["", "", " ", "  "]);
      return [`${edge()}${words.join(gap())}${edge()}`];
    },
  },
  percent: {
    reference: (part, whole) => (whole === 0 ? "0%" : `${Math.round((part / whole) * 100)}%`),
    boundaries: [
      [0, 0],
      [5, 0],
      [1, 0],
      [12, 0],
      [1, 4],
      [2, 3],
      [0, 5],
      [5, 5],
      [1, 3],
      [2, 7],
    ],
    generate(random) {
      for (;;) {
        const whole = random.next() < 0.25 ? 0 : random.int(1, 500);
        const part = whole === 0 ? random.int(0, 100) : random.int(0, whole);
        const halfway = whole > 0 && (200 * part) % whole === 0 && ((200 * part) / whole) % 2 === 1;
        if (!halfway) return [part, whole];
      }
    },
  },
  median: {
    reference: median,
    boundaries: [
      [[7]],
      [[1, 2]],
      [[3, 1, 2]],
      [[4, 1, 3, 2]],
      [[1, 2, 3, 100]],
      [[10, 2, 8, 4]],
      [[5, 1, 9, 3, 7, 11]],
      [[2, 2, 4, 4]],
      [[1, 2, 100]],
    ],
    generate(random) {
      for (;;) {
        const values = Array.from({ length: random.int(3, 12) }, () => random.int(-50, 150));
        const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
        const midrange = (Math.min(...values) + Math.max(...values)) / 2;
        const middle = median(values);
        if (middle !== mean && middle !== midrange && mean !== midrange) return [values];
      }
    },
  },
  ordinal: {
    reference(n) {
      const lastTwo = n % 100;
      if (lastTwo >= 11 && lastTwo <= 13) return `${n}th`;
      return `${n}${{ 1: "st", 2: "nd", 3: "rd" }[n % 10] ?? "th"}`;
    },
    boundaries: [
      0, 1, 2, 3, 4, 10, 11, 12, 13, 14, 21, 22, 23, 101, 102, 103, 111, 112, 113, 121, 211, 212,
      213, 1011, 1111,
    ].map((n) => [n]),
    generate: (random) => [
      random.next() < 0.4 ? random.int(0, 999) * 100 + random.int(11, 13) : random.int(0, 100000),
    ],
  },
  slugify: {
    reference: (title) =>
      title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, ""),
    boundaries: [
      "Draft!",
      "Release notes",
      "Q3: Sales & Costs",
      "Hello?",
      "(Notes)",
      "  Weekly plan  ",
      "...Q4...",
      "",
      "!!!",
      "a",
      "-a-",
      "A--B",
    ].map((title) => [title]),
    generate(random) {
      const edge = () => (random.next() < 0.6 ? random.text(" !?.()-:&", random.int(1, 3)) : "");
      return [`${edge()}${random.text(PRINTABLE, random.int(0, 20))}${edge()}`];
    },
  },
};

const generated = new Map();

export function inputsFor(id) {
  if (!generated.has(id)) {
    const { boundaries, generate } = REFERENCES[id];
    // One seed per function, from its name, so adding a function changes no other's inputs.
    const seed = [...id].reduce(
      (hash, char) => Math.imul(hash ^ char.charCodeAt(0), 16777619),
      2166136261,
    );
    const random = randomSource(seed);
    const inputs = [...boundaries];
    while (inputs.length < INPUT_COUNT) inputs.push(generate(random));
    generated.set(id, inputs);
  }
  return generated.get(id);
}

export function referenceOutcome(id, args) {
  try {
    return [true, REFERENCES[id].reference(...structuredClone(args))];
  } catch {
    return [false];
  }
}

export function sameOutcome(candidate, reference) {
  if (!candidate[0] || !reference[0]) return candidate[0] === reference[0];
  const [a, b] = [candidate[1], reference[1]];
  if (typeof a === "number" && typeof b === "number")
    return a === b || (Number.isNaN(a) && Number.isNaN(b));
  return isDeepStrictEqual(a, b);
}
