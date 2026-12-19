---
# Normative token names and roles. Values live in code; this file never copies them.
sources:
  colors: packages/ui-tokens/src/index.ts # webDarkTokens / webLightTokens (web, Electron chrome); pageDarkTokens / pageLightTokens (bot-built pages, emails); darkTokens / lightTokens (mobile)
  colors-css: packages/ui-tokens/src/tokens.css # generated, do not edit
  tailwind-theme: packages/ui-web/src/styles.css # @theme: type scale, radius, color utilities
  sizes: packages/ui-tokens/src/layout.ts # control and row heights, corner radii (web reads control heights through packages/ui-web/src/lib/control-size.ts)
  icons: packages/ui-tokens/src/icons.ts # icon roles: the web's Lucide name, mobile's SF Symbol, Exact's symbol
  components: packages/ui-web/src/components/ui
  bot-colors: packages/contracts/src/bots/bot-avatar.ts # BOT_COLOR_LIST, the bot avatar palette on web and desktop
default-theme: dark
brand: light purple on medium-dark gray (web and desktop only; mobile keeps its own palette)
surfaces: # web and desktop, bottom to top in dark mode; see "Surfaces" for light; mobile keeps its own steps
  - sidebar # app navigation, one gray step below background in dark
  - background # page, the base gray
  - dialog # modal panels, one step above background
  - card # raised blocks, also muted and popover, one step above background
fills:
  muted: tracks, wells, quiet containers
  accent: hover and pressed fill (ink at low opacity)
  secondary: quiet button fill
  input: control borders and dark-mode selected fills # web and desktop selection may move to purple; see "Purple"
ink:
  foreground: primary text
  muted-foreground: secondary text
  faint-foreground: tertiary text # web and desktop: at least 4.5:1 on every surface it sits on, in both themes
  primary: the one strong action # web and desktop: purple; the label is dark on the dark theme's light purple, white on the light theme's deep purple
  link: link text # web and desktop: see "Purple"
  ring: focus ring # web and desktop: see "Purple"
status: [destructive, success, warning] # web and desktop: each always with an icon or a label
identity: botColors on mobile, BOT_COLOR_LIST on web and desktop # bot hues; never tint other UI with them
type-scale: [caption, label, body-sm, body, body-lg, heading3, heading2, heading1, display]
control-sizes: [xs, sm, default, lg, xl]
radius: [sm, md, lg, xl, 2xl] # all derived from --radius
---

# Rakazo design

The token roles above are the machine-readable summary; values live in the files under `sources`.
How to build and check UI is the [ui-design skill](.agents/skills/ui-design/SKILL.md), with
[components](.agents/skills/ui-design/references/components.md) and the
[visual system](.agents/skills/ui-design/references/visual-system.md). The skill and this file say
what each role must do; the code holds the values. Where a web or desktop value breaks a role's
rule, fix the value. Where the skill describes a component differently from the code, the code is
right and the skill should be fixed.

Mobile keeps its existing palette (`darkTokens`, `lightTokens`, `botColors`) and its existing
colour principle, which the [ui-design skill](.agents/skills/ui-design/SKILL.md#principles) states
as the mobile rule.

## Purple

This section holds on web and desktop only.

Purple's role in the chrome is being measured. It is one of the main action, selection, focus or
the working state. The result replaces this paragraph.

Measured, not chosen: link text and the focus ring stop using blue, because a blue light enough to
pass contrast on the gray sits too close to the purple under protanopia simulation (OKLab
distance 4.0, scaled by 100, against a floor of 8). Until the measurement lands, `link` and `ring`
use purple. The colour change sets `status-working` and `unread`, and the measurement may move
them.

## Known gaps

These need a decision from maintainers rather than a code change:

- No elevation or motion tokens. The skill's elevation and motion conventions describe current usage; tokens would only
  be worth adding once a second value is needed for the same role.
- Light-theme `card` and `muted` are darker than `background`, the opposite of dark, where they
  are lighter. Worth a deliberate decision rather than a per-component fix.

These are code that does not yet meet the roles above:

- The web palettes still hold ink on near-black with a blue `link` and `ring`. The target values
  are in the [first-change map](docs/context/first-change.md#colour).
- Light `faint-foreground` falls below 4.5:1 on every light surface, and the light `success` and
  `warning` inks fall below it on `card` and `sidebar`. On the target dark grays,
  `faint-foreground`, the three status inks and `link` fall below 4.5:1 on the step above
  background, and `destructive` also on background. The colour change darkens the failing light-theme
  inks and lightens the failing dark-theme inks; it never drops a contrast pair from
  `packages/ui-tokens/src/appearance.test.ts`.

Tinted boxes that stay hand-built on purpose, because `Notice` (a message in a box) doesn't fit:

- The account deletion container holds the final form, not just a message.
- The MCP servers error wraps `ErrorNotice`, which adds a troubleshooting link.
- The computer screen's send error is an edge-to-edge strip across the pane.
- The composer error is an animated strip above the message box, with its own actions.

`destructive` buttons and menu items were all checked: each one confirms an action, sits in a
menu, or ends or declines a call, so none needs the neutral treatment.
