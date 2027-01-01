# Tracewell: Accessibility Conformance Report

|                        |                                                                                         |
| ---------------------- | --------------------------------------------------------------------------------------- |
| **Product**            | Tracewell Data Workbench 0.1.0, Lite and Desktop editions (one interface for both)     |
| **Document**           | Accessibility conformance report against WCAG 2.2, Levels A and AA (UI-05, NFR-12)     |
| **Date**               | 4 December 2026; last changed 1 January 2027                                            |
| **Author and owner**   | Prasad (Prasad-DataAnalyst)                                                             |
| **Companion documents** | `docs/tracewell-architecture.md` (SAD, decision D-26), `docs/tracewell-product-spec.md` |

## How the interface was evaluated

- **Automated, on every build.** `tests/e2e/a11y.spec.ts` runs in the pipeline against the production build, once with the Lite engine and once with the native engine. It opens every view, every dialog and every menu, in the light and dark themes and in both densities, and runs axe-core with every WCAG 2.0, 2.1 and 2.2 rule at Levels A and AA. Any violation fails the build, whatever its impact.
- **Tracewell's own checks, for what axe does not test.**
  - Pointer targets of at least 24 by 24 CSS pixels in every state, applying the criterion's exceptions (2.5.8).
  - A focus ring of at least 2 pixels and 3:1 contrast at each tab stop, in both themes, whose element is not covered (2.4.7, 1.4.11, 2.4.11).
  - Panels docked and sized without dragging, a map area drawn with two clicks, and a chart's range typed or zoomed (2.5.7).
  - No sideways scrolling of the page, of the 30 dialogs its menus open on one dataset, of the boil-off and the emissions form with what their rows come to, of the comparison's form and answer, or of the emissions statements with their export, at 320 CSS pixels (1.4.10).
  - No text cut off with the criterion's text spacing applied (1.4.12).
  - The end of a job, and its pausing and going on, announced in a live region (4.1.3).
  - A keyboard-only import, check, cell edit and export (2.1.1).
- **Review.** The criteria that need judgment were reviewed against the code; the remarks below say how each is met.

Conformance terms: **Supports** (the criterion is met with no known defect), **Partially supports**, **Does not support**, and **Not applicable**. Criterion 4.1.1 Parsing is obsolete in WCAG 2.2 and is not listed.

## Level A

| Criterion | Conformance | Remarks |
| --------- | ----------- | ------- |
| 1.1.1 Non-text Content | Supports | Icons beside text are hidden from assistive technology; a control shown only as a symbol has a name, such as each column's "Column well_id actions". The map has a name and a text status line ("10 of 10 rows placed"), and the data grid holds the same data as text. Each chart panel is named with its column, its number of points and its least and greatest values, and Values charted, as a table, gives each column's points, missing numbers, least, greatest, first and last as text. |
| 1.2.1 Audio-only and Video-only (Prerecorded) | Not applicable | No audio or video. |
| 1.2.2 Captions (Prerecorded) | Not applicable | No audio or video. |
| 1.2.3 Audio Description or Media Alternative (Prerecorded) | Not applicable | No audio or video. |
| 1.3.1 Info and Relationships | Supports | The work area is the main landmark and the status bar a status region. Panes and dialogs have headings, tables have header cells, and every field has a label. The menu bar, tabs, project tree, data grid and the palette's combobox carry their WAI-ARIA roles. |
| 1.3.2 Meaningful Sequence | Supports | The reading order is the visual order: menu bar, toolbar, project tree, views, properties, bottom panel, status bar. In a right-to-left language the side docks come in screen order, left to right, because the splitters work in screen terms (SAD decision D-29); each dock is a region of its own, and F6 moves through the regions in reading order. |
| 1.3.3 Sensory Characteristics | Supports | Instructions name controls by their text, such as "File › Import file…", never by shape, colour or place alone. |
| 1.4.1 Use of Color | Supports | Severities, states and check results are words as well as colours, and links are underlined. Density cells on the map are one colour from light to dark, outlined, and zooming in shows the places themselves. A chart has one column per panel, named by the panel's title, so every line is the same colour; the row selected is marked by a rule and a ring, and the cursor is dashed. |
| 1.4.2 Audio Control | Not applicable | No audio. |
| 2.1.1 Keyboard | Supports | Every command is in a menu and in the command palette (Ctrl+Shift+P). The grid, tree, tabs (a dock's panels among them) and splitters work with the keyboard, and an area to keep can be given as a bounding box in Data › Filter…. A chart's panels take the focus in turn: the arrow keys move from point to point and read each value out, Enter selects the row, and + and − zoom. The keyboard-only test imports, checks, edits a cell and exports. |
| 2.1.2 No Keyboard Trap | Supports | Escape closes every dialog, menu, cell editor and the palette, and a chart's list of columns; Tab leaves the map and the chart. |
| 2.1.4 Character Key Shortcuts | Supports | Shortcuts use Ctrl or a function key. Enter and F2 edit a cell, and Delete closes a tab, only while that cell or tab has the focus. |
| 2.2.1 Timing Adjustable | Supports | Nothing has a time limit. |
| 2.2.2 Pause, Stop, Hide | Supports | Nothing moves, blinks or scrolls by itself. A progress bar shows a running job and stops when it ends, and a job can be cancelled; a long one can be paused and resumed (decision D-33). |
| 2.3.1 Three Flashes or Below Threshold | Supports | Nothing flashes. |
| 2.4.1 Bypass Blocks | Supports | F6 and Shift+F6 move between the regions and F10 goes to the menu bar. Each pane has a heading, and the work area is the main landmark. |
| 2.4.2 Page Titled | Supports | The window title names the view in front and the project, such as "well_daily – North Sea wells – Tracewell". |
| 2.4.3 Focus Order | Supports | Focus follows the visual order. A dialog takes the focus when it opens and gives it back when it closes. In a right-to-left language, Tab visits the left dock before the views; F6 moves through the regions in reading order. |
| 2.4.4 Link Purpose (In Context) | Supports | Link text says what it opens, such as "software bill of materials" and "licence texts". |
| 2.5.1 Pointer Gestures | Supports | The map zooms with its + and − buttons as well as by pinching, and an area is drawn with two clicks as well as by dragging. A chart's range is narrowed by a drag or by Zoom in, Zoom out and the From and To fields. |
| 2.5.2 Pointer Cancellation | Supports | Controls act when the pointer is released, and an area being drawn is cancelled with Escape. A point on a chart is selected, or a range set, when the pointer is released. |
| 2.5.3 Label in Name | Supports | Accessible names start with the visible text; the toolbar's "Import" button is named "Import: done". |
| 2.5.4 Motion Actuation | Supports | Nothing responds to moving the device. |
| 3.1.1 Language of Page | Supports | The page declares the interface's language (`lang`, English by default) and its writing direction (`dir`), both following View › Language… (SAD decision D-29). |
| 3.2.1 On Focus | Supports | Focusing a control never changes the context. |
| 3.2.2 On Input | Supports | Choosing a value filters or previews in place; a change is made only by an explicit Apply, Record or Run. |
| 3.2.6 Consistent Help | Supports | Help is in the same menu in every state: keyboard shortcuts, the licences and About. |
| 3.3.1 Error Identification | Supports | A refused action says what is wrong, in words, in its dialog or in the error banner, which is an alert. |
| 3.3.2 Labels or Instructions | Supports | Every field has a label, and the reason asked for each decision states its minimum length. |
| 3.3.7 Redundant Entry | Supports | The profile is remembered, dialogs open with the values in force, and a reason can be offered as a suggestion rather than typed again. |
| 4.1.2 Name, Role, Value | Supports | Native controls are used where they exist. The menu bar, tabs, tree, grid, combobox and listbox follow the WAI-ARIA patterns, and axe checks every state. |

## Level AA

| Criterion | Conformance | Remarks |
| --------- | ----------- | ------- |
| 1.2.4 Captions (Live) | Not applicable | No audio or video. |
| 1.2.5 Audio Description (Prerecorded) | Not applicable | No audio or video. |
| 1.3.4 Orientation | Supports | Nothing locks the orientation. |
| 1.3.5 Identify Input Purpose | Supports | The one field about the user, their name, has `autocomplete="name"`. |
| 1.4.3 Contrast (Minimum) | Supports | Text keeps 4.5:1 against every surface in both themes. The light theme's success green was darkened to #1b7548 for this, and axe checks contrast in every state. |
| 1.4.4 Resize Text | Supports | The layout follows the browser's or webview's zoom to 200 per cent, and dialogs fit the window, scrolling within themselves. |
| 1.4.5 Images of Text | Supports | No images of text. |
| 1.4.10 Reflow | Supports | At 320 CSS pixels wide neither the page nor the forms of the comparison and of the emissions statements scroll sideways, and dialogs fit. The data grid, the map, the chart and wide tables, such as a report's by well or an emissions statement's by source, need two dimensions, an exception the criterion makes, and scroll within their panes or in regions of their own that take the focus; View › Panel sizes… gives a pane more room. |
| 1.4.11 Non-text Contrast | Supports | Field borders and splitter lines keep 3:1 (`--tw-control-border`). The browser's own parts of a field, such as a date's calendar button, are drawn for the theme in use (`color-scheme`). The focus ring keeps 3:1 against what it is drawn on, tested at every tab stop. Map places and the outlines of density cells are in the accent colour, and so are a chart's lines and points. |
| 1.4.12 Text Spacing | Supports | With the criterion's line, paragraph, letter and word spacing applied, no button, menu item, tab, label, heading or dialog text is cut off. |
| 1.4.13 Content on Hover or Focus | Supports | Only the browser's own tooltips appear on hover. Menus and the palette open when chosen and close with Escape. |
| 2.4.5 Multiple Ways | Supports | Every view and command is reached from its menu and from the command palette; stages also from the process toolbar, and datasets from the project tree. |
| 2.4.6 Headings and Labels | Supports | Panes and dialogs are headed by what they hold, and fields are labelled by what they take. |
| 2.4.7 Focus Visible | Supports | Every focusable control shows a 2-pixel focus ring; on a button filled with the accent colour, the ring is drawn in the button's text colour. Tested at each tab stop in both themes. |
| 2.4.11 Focus Not Obscured (Minimum) | Supports | Nothing is fixed over the work area, and a grid cell reached with the keyboard scrolls clear of the grid's header. A chart's panel takes the focus on its own, so it is scrolled into view. The test checks that the middle of each focused element is not covered. |
| 2.5.7 Dragging Movements | Supports | View › Panel sizes… sizes the docks without dragging a splitter, and View › Panels… moves a panel to another dock or hides it (SAD decision D-27), which is never done by dragging. An area is drawn on the map with two clicks, and a chart's range is typed in its From and To fields or zoomed with buttons. The map's view moves without dragging: a density cell clicked zooms to it, a double click zooms in on a point, and the − button zooms out. |
| 2.5.8 Target Size (Minimum) | Supports | Controls are at least 24 by 24 CSS pixels in both densities, and a check box counts with its label. The splitters are thin by design, so they do not take clicks meant for the panes beside them; View › Panel sizes… does the same with full-size controls, the criterion's equivalent exception. The test checks every state. |
| 3.1.2 Language of Parts | Supports | View › Language… names each language in its own language and marks it with its `lang`. Values from users' files are shown as they are, each laid out in its own direction; they are data, not interface text. |
| 3.2.3 Consistent Navigation | Supports | The menu bar, toolbar and panes are in the same place and order in every state. |
| 3.2.4 Consistent Identification | Supports | A function has the same name wherever it appears, in a menu, the palette or a view. |
| 3.3.3 Error Suggestion | Supports | Every engine error carries a fix (UI-07), shown with the message. |
| 3.3.4 Error Prevention (Legal, Financial, Data) | Supports | Each change to data needs a recorded reason and can be reverted with a compensating entry; nothing is deleted. Steps show a preview before they are applied. |
| 3.3.8 Accessible Authentication (Minimum) | Not applicable | There is no authentication; a profile is chosen by its name. |
| 4.1.3 Status Messages | Supports | The end of each job (finished, failed or cancelled), and a job pausing or going on, is said in a polite live region. The status bar, the issue count, the previews, the map status and a chart's status and the value at its cursor are live regions, and errors are alerts. |

## Known limitations

- **Screen readers.** The interface has not yet been used with NVDA, JAWS, Narrator or VoiceOver. The claims above rest on the automated checks and the review. A pass with each screen reader is part of the release checklist for the Windows desktop build.
- **The PDF report.** It is an exported document, not part of the interface. It is not tagged for screen readers (PDF/UA), and it shows characters outside the standard PDF fonts as "?" (SAD decision D-25); the package's text files hold the exact content.
- **Languages.** The interface is in English only, with two pseudo-languages that check translation and mirroring (SAD decision D-29). Its messages, the engines' error messages and their other texts can be translated; evidence, such as how a detection was reached and an export's read-back checks, stays in English.
