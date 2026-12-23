---
name: ui-design
description: How Rakazo UI looks and how to check it. Use whenever you build or change UI on web, desktop or mobile, before calling it done, and whenever you look at a screenshot of your own UI.
---

# Rakazo UI design

## Principles

1. **Calm.** Fewest elements that do the job. Progressive disclosure over persistent
   explanation. Read first, edit second.
2. **Close both gulfs.** Every web and desktop screen answers two questions for someone who has
   never seen it. Execution: can I tell what to do here and how? Evaluation: can I tell what
   happened and whether it worked? On the first-change path and on any screen that shows an agent,
   also answer the four delegation questions in the
   [first-change map](../../../docs/context/first-change.md#questions-every-screen-answers).
3. **Show the work, on web and desktop.** Show the real thing (the plan, the diff, the check
   output, the running command) in place of a summary of it. Disclose rare controls later, never
   live state.
4. **Words are the last resort, on web and desktop.** Whenever a word is removed, a signifier or a
   live state does its job, and a screenshot shows it does. A word stays when nothing else does
   the job.
5. **Purple on gray, on web and desktop.** Light purple on medium-dark gray.
   [DESIGN.md](../../../DESIGN.md#purple) gives purple's role in the chrome. The dark theme's
   fill is light purple with a dark label. As a
   [working assumption](../../../docs/context/first-change.md#working-assumptions), the light
   theme stays and uses a deeper step of the same purple for the fill, with a white label, and for
   purple text, such as links.
   Other hues mean status (destructive, success, warning) or identity (a bot), and a status colour
   always comes with an icon or a label. The target values are in the
   [first-change map](../../../docs/context/first-change.md#colour).
6. **Monochrome, on mobile.** Primary is ink. Colour means status (destructive, success, warning)
   or identity (a bot). Nothing else gets a hue. Mobile keeps its existing palette (`darkTokens`,
   `lightTokens`, `botColors`).
7. **Web and desktop share `packages/ui-web`.** Mobile is native-first and may diverge when the
   native pattern is better. The first-change path is web and desktop only; on mobile it is a
   stated gap, not a parity failure.
8. **Tokens, not values.** Every colour is a semantic token, and controls take their height from
   the `size` prop.

Before building, read what you need:

- [references/components.md](references/components.md): which shared component to use (buttons,
  pickers, dialogs, notices, settings rows) and how. Reuse these before writing anything by hand.
- [references/visual-system.md](references/visual-system.md): surfaces and fills in both themes,
  type scale, spacing, radius, elevation, motion and icons.

## Copy

Every visible word is UI. No explainer text that repeats the interface. A picker carries a label
or sits beside the thing it chooses for. No raw ids on screen. UI strings go through Lingui. A
PR that adds user-facing copy quotes it and says why it can't be removed or disclosed later.

Observed in existing copy, not yet agreed with maintainers: sentence case, short and plain; empty
states say what goes here and offer the one action that adds it; errors say what happened and
what to do, without blame.

## Mobile

Native-first: Expo Router, Expo UI (SwiftUI, Liquid Glass), native sheets, menus, alerts,
pickers and switches. Custom surfaces (thread, composer, avatars, cards) use `StyleSheet` with
tokens from `apps/mobile/lib/appearance/appearance.ts`. System chrome uses `PlatformColor` via
`lib/native/native.ts`.

**Prefer full-width buttons on mobile cards.** When a mobile card or bottom action row has a single primary button (such as "Open computer" or a recovery CTA), make it full-width (`fill`, default size) rather than a small right-aligned compact pill. Reserve `size="compact"` and `fill={false}` for dense multi-button rows or inline header buttons.

**Floating glass controls hover transparently over scrolling content.** When a screen places
floating glass buttons or pills (`GlassSurface`, `GlassIconButton`, or `.glass` / `variant="floating"`
on web) at the top or bottom of a list or scroll view, position the container absolutely over the
scroll view with `pointerEvents="box-none"` and no opaque bar background behind it. Let the scroll
view extend to the edge underneath the buttons, and reserve top/bottom inset or spacer room in the
list so the first and last items (and any jump pills) can scroll clear of the controls. Never place
floating glass buttons in a flex sibling bar that clips content behind a solid background.

## Declutter pass

A screen that works can still be poor. The usual failure is noise: every capability visible at
once, the same fact said twice, several colours fighting for attention, and edit controls where
someone only wanted to read. On web and desktop the other failure is hiding: a summary where the
work could show, or an agent whose state takes a click to learn. Do this pass on every UI change,
from a real screenshot, not from the code.

### 1. Look at it

Capture the screen in its common state (web E2E screenshot, simulator, emulator), in **both
themes**. Code review does not show noise; a screenshot does. Look at it as someone who opened
it to do one thing.

### 2. Inventory every element

List every visible word, control, colour and container, top to bottom. For each ask, in this
order:

1. **Remove?** Does it earn its place on this screen, for most visits? Explainer copy that
   restates a label, a heading that repeats the values under it, a field that repeats the
   title, a status that is obvious: delete. On web and desktop, never remove whether the agent
   is working, waiting for the person, or stuck.
2. **Merge?** Is the same fact shown twice (title and a name field, a group label and its rows,
   a summary and the controls that set it)? Keep one.
3. **Disclose later?** Is it needed only sometimes? Move it behind a tap:
   - Read first, edit second. Open a record as a calm summary; put the form behind **Edit**.
     Inputs everywhere tell people they must fill something in.
   - A long list (history, runs, logs) becomes one row with a chevron to its own screen. On web
     and desktop, the output of the step the agent is running now is not history: it stays in
     view while it runs.
   - Rare or destructive actions (delete, export, test, remove one item) go in a menu, the edit
     screen, a swipe, or the bottom of the edit form, not repeated per item.
4. **Shrink?** Could an icon replace a word (add, share, play, more) where the meaning is
   universal? Give it an accessible label. On web and desktop, reuse symbols engineers know from
   their editor and Git host before inventing one. On the first-change path a control keeps its
   text label until a first-time test with new engineers shows they name its action without it.
   Could a value sit at the end of its row instead of taking its own row?

### 3. Order by use

The control people touch most goes first (an on/off switch, the main content). Then the content
they came to read. Then secondary facts (schedule, next run). Navigation rows (history,
settings) and the way into editing go last.

### 4. Colour

Text is ink and secondary gray. Destructive red appears once, where deleting happens, not on
every row. A switch's own colour is enough; do not add coloured buttons around it.

On web and desktop the one accent is purple, in the role [DESIGN.md](../../../DESIGN.md#purple)
gives it. A status colour appears only where that status is true now, and always with an icon or
a label, because red and green sit close together under deuteranopia. Count the distinct colours
in the screenshot: more than ink, gray, purple and one colour per live status is noise.

On mobile, one accent at a time. Use the accent for the single primary action or link. Count the
distinct colours in the screenshot: more than ink, gray, one accent and (rarely) one red is noise.

### 5. Consistency of controls

One kind of button per job. Do not mix floating pills, full-width filled buttons, tinted text
rows and header buttons on one screen. On mobile, prefer the platform's places: header buttons
for Save/Cancel/Edit and icons, list rows for navigation, native menus for choices, swipe or a
menu for per-item actions.

### 6. Read it as a newcomer

Removing is half the pass. Look at the result as someone who has never seen the screen and
cannot read the code. For each control, can they say what it acts on and what happens when they
use it? If not, the screen is too bare, not clean:

- A picker shows only its current value with no label and no row or heading that says what it
  picks (a bot name floating beside a button). Give it a label, or move the choice to the moment
  it matters (a menu off the action it configures).
- Two items that do the same job use different controls (one app has a Connect button, another
  hides in a "Connect…" dropdown). Give them the same row and action.
- A raw id or internal value shows where a name belongs.
- An action's label does not say what it does to what ("Connect" on its own, away from the thing
  it connects).

Fix these with structure first (labels, grouping, one row per thing), and only then with the
fewest words that make the screen readable.

### 7. Check both gulfs

This step applies on web and desktop. From the screenshot alone, answer the execution and
evaluation questions as someone handing work to an agent for the first time.

On a screen on the first-change path or one that shows an agent, also answer the delegation
questions that apply to its step and to the state it shows: an empty first screen has no result
to review. Capture the agent in each live state it can be in on that screen (working, waiting for
the person, stuck, finished) and check that each one reads differently without colour alone.
A Projects task's `phase` names its state:

| State                  | Phases                                                                          |
| ---------------------- | ------------------------------------------------------------------------------- |
| working                | `planning`, `working`, `checking`                                               |
| waiting for the person | `new`, `plan_ready`, `asking`, `stopped`, `changed`, `check_failed`, `verified` |
| stuck                  | `failed`, `check_interrupted`, `interrupted`, `drifted`                         |
| finished               | `archived` (and `accepted`, when the accept step adds it)                       |

For every word of chrome copy (the interface's own words, not the content it shows) you removed,
name the signifier or live state that now does its job and point to it in the screenshot. For
every word of chrome copy you kept, say why nothing else could do its job. A control's text label
on the first-change path is outside this count: it stays until the first-time test under
**Shrink?** in step 2 says otherwise.

### 8. Redo the screenshot and compare

Capture again and put old and new side by side. Count elements and colours before and after. If
a reference design or a sibling screen exists, match its density and structure. Keep going until
nothing more can be removed without losing what the screen is for. For a PR, embed the CI E2E
screenshot.

### Signs you are not done

- Every field on a view screen is editable.
- The header title also appears in the body.
- A group label says what its rows already say.
- Each item in a list carries its own Remove/Delete text button.
- More than one filled or coloured button is visible.
- A history or log list is expanded inline on a detail screen.
- Copy explains what a control does when its label already says it.
- Floating or glass buttons sit in an opaque bar that clips scrolling content instead of hovering transparently over it.
- On web and desktop, a sentence summarises the plan, the diff or a check where the thing itself
  could show.
- On web and desktop, someone has to open a panel or menu to learn whether the agent is working,
  waiting or stuck.
- On web and desktop, a status reads only through its colour.
- On web and desktop, link text or the focus ring is blue.

### Signs you went too far

- A control's purpose is clear only to someone who built it.
- Similar things on the screen connect, open or change in different ways.
- A dropdown or picker has no label and nothing nearby says what it chooses.
