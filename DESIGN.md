# SignLoop design system

SignLoop helps people read a contract, check the wording and decide what to ask before signing. The public tour gives the copper ribbon and headline room to move. In the workspace, the contract takes priority. Keep the current section, the source wording and the next action easy to find.

## SignLoop Implementation

Use this section for product changes. The [design references](#design-references) record where the ideas came from.

- **Give one action visual priority.** On the tour, fill **Start a review** and outline **View sample**. In a contract, the primary action changes from **Start Analysis** to **Ask about this contract** once an analysis is available.
- **Use copper sparingly.** It traces the loop, picks out a word in a headline and marks the current section. Filled buttons use ivory or graphite. Hover and selection use neutral surfaces.
- **Show structure with spacing and fine rules.** Keep buttons, cards and the composer flat. Reserve directional shadows for menus and dialogs. Avoid glows, gradient fills and pill-shaped controls.
- **Keep evidence close to the claim.** Distinguish a quotation from SignLoop’s interpretation. Label its source and let readers open verified contract wording in context.

### Colour and contrast

Dark is the default. The header and sidebar toggle light and dark. **Settings → Appearance** also offers **System**. Both themes use the same hierarchy and semantic classes.

| Tailwind token | Dark | Light | Role |
| --- | --- | --- | --- |
| `background` | `#141516` | `#f7f7f4` | Graphite or paper canvas |
| `foreground` | `#f3f2ee` | `#202123` | Headings, body copy and selected labels |
| `card` | `#1c1d1f` | `#ffffff` | Panels, sidebar and composer |
| `popover` | `#232426` | `#ffffff` | Menus, dialogs and toasts |
| `muted` | `#28292b` | `#f1f1ed` | Recessed details and quiet hover states |
| `secondary` | `#2c2d30` | `#eaeae6` | Selected rows, user messages and disabled primary buttons |
| `accent` | `#333437` | `#e9eae6` | Highlighted menu rows and open controls |
| `subtle-foreground` | `#cccdcc` | `#4b4d4f` | Supporting text and field labels |
| `muted-foreground` | `#acaeaf` | `#616363` | Captions, dates and metadata |
| `border` | `#333437` | `#e0e1dc` | Dividers and panel edges |
| `input` | `#47494c` | `#cccdc7` | Control and overlay outlines |
| `primary` | `#f1efe9` | `#222325` | Filled action |
| `primary-foreground` | `#17181a` | `#ffffff` | Text and icons on the filled action |
| `primary-text` | `#efc29b` | `#814821` | Copper links, mark and small details |
| `ring` | `#d9ae89` | `#975526` | Keyboard focus |
| `destructive` | `#ff938a` | `#ab291f` | High risk, errors and destructive actions |
| `highlight` | `#f5c470` | `#834c00` | Medium risk and cautions |
| `success` | `#83cfaf` | `#11624e` | Low risk and successful outcomes |

Pair `bg-primary` with `text-primary-foreground`. Use `text-primary-text` for copper on a neutral surface. Always spell out risk and status alongside any colour or dot. Aim for at least 4.5:1 contrast for text and 3:1 for focus indicators against adjacent surfaces, including tinted and selected states.

### Identity and typography

Use [SignLoopMark and SignLoopWordmark](apps/web/components/brand.tsx) for the tilted, two-colour loop. Keep the wordmark legible in a compact header by switching to the mark alone when space is tight. Preserve the accessible name. The [app icon](apps/web/app/icon.svg), favicon and Apple icon share this silhouette.

[The root layout](apps/web/app/layout.tsx) loads Inter and italic Instrument Serif through `next/font`. The sans-serif stack also accepts a locally installed PPNeueMontreal. Reserve `.signature` for short emphasis such as “sign.” in the tour and “reviewing?” in the empty chat.

| Context | Treatment |
| --- | --- |
| Tour | Fluid display type, weight 450, tight tracking. The desktop opening title scales up to 134px and subsequent headings to 108px. |
| Empty chat | 32–48px medium, centred over the composer |
| Workspace title | `.app-title` at 36px, rising to 42px from `md` |
| Card and settings headings | 18px semibold for cards, 16px for grouped settings |
| Reading text | `text-sm` uses 15px type with a 22px line height. Use relaxed leading for longer passages. |
| Controls and metadata | 14px button and menu text, 13px field labels, 12px captions. Use tabular numerals for dates and section numbers. |

### Controls and surfaces

Use the shared [UI components](apps/web/components/ui). The radius increases from a small label to a containing panel. Use circles for dots and radio indicators.

| Element | Radius | Size and behaviour |
| --- | --- | --- |
| [Badge](apps/web/components/ui/badge.tsx) | `rounded-tag` · 4px | Compact text, optional status dot, quiet fill |
| Menu row | `rounded-sm` · 5px | 36px minimum height, 44px on coarse pointers, 16px icons |
| [Button](apps/web/components/ui/button.tsx) | `rounded-button` · 7px | Default 40px high, small 32px, large 44px, icon 36px square |
| [Input](apps/web/components/ui/input.tsx) | `rounded-button` · 7px | 40px high. Text inputs and textareas use 16px type on phones and 14px from `md`. |
| [Dropdown](apps/web/components/ui/dropdown-menu.tsx) and [select](apps/web/components/ui/select.tsx) | `rounded-lg` · 9px | Inset rows by 4px. Limit height to the available space and scroll long lists. |
| [Card](apps/web/components/ui/card.tsx) and [dialog](apps/web/components/ui/dialog.tsx) | `rounded-card` · 12px | Fine border and 20px padding, increasing to 24px from `sm` |

**Buttons.** Use the default variant for the primary action, outline for alternatives and ghost for utilities. Disabled primary buttons have a muted fill and label. Give icon-only controls an accessible name. Keep the visible label in the accessible name when adding context.

**Menus.** Use a dropdown for actions and a select for a form value. Group related choices under short labels. Show the current choice with a check and use a separate highlight for keyboard focus. Let long model and document names wrap in the menu. Escape closes a menu and returns focus to its trigger.

**Dialogs.** Keep a 16px gap from the viewport edges and let long content scroll inside. Stack footer actions on phones. Use an [alert dialog](apps/web/components/ui/alert-dialog.tsx) to confirm deletion, name what will be lost and keep Cancel visible. When a menu opens a confirmation, return focus to the original menu trigger on dismissal.

**Files.** Reserve dashed borders for file drop zones. Once a file is selected, [DocumentPicker](apps/web/components/document-picker.tsx) replaces the prompt with a solid row containing the file name, size and **Change**. Keep the suggested document title editable.

### Public tour and motion

The [tour](apps/web/components/landing-hero.tsx) at `/` is a separate entry point. **Start a review** opens temporary chat at `/?chat=1`. **View sample** opens the fictional report at `/sample`. Visitors can read the tour, sample and privacy policy before the [privacy notice](apps/web/components/privacy-notice.tsx) appears on first entry to the workspace.

A single [canvas](apps/web/components/constellation.tsx) carries the [3D ribbon](apps/web/components/loop.ts) through six scenes. The same particles form the loop, brain, contract pages, risk chart, network and closing loop. Alternate the artwork and copy on desktop. On portrait phones, centre the artwork above the copy. Keep the header and footer clear of the text.

- Wheel, trackpad and keyboard navigation move through the chapters. Allow a tall chapter to scroll to its end before advancing. Touch uses native scroll snapping.
- Centre a single text button in the footer. **Scroll to explore** advances one scene and becomes **Back to top** on the last scene. Keep inactive chapters out of the tab order.
- With reduced motion, show each scene as a still and reveal its text immediately. Skip the 130ms, 3px entrance used by workspace menus and dialogs.

### Workspace patterns

| Surface | Layout and interaction |
| --- | --- |
| [Navigation](apps/web/components/dashboard.tsx) | Keep Chat, Contracts and Projects easy to switch between. The open sidebar is 18rem wide from `md` and fills the screen on phones. Keep saved items and search above account controls. |
| [Chat](apps/web/components/chat-panel.tsx) | Centre the composer in a column up to 48rem wide. Put **Spot risks**, **Find deadlines** and **Explain a clause** below it. Each appends to the editable draft. Keep Send disabled for an empty message. Show user messages on a neutral fill and assistant replies directly on the page. |
| [Reply steps](apps/web/components/chat-turn-activity.tsx) | Say who answered and how the reply stands in one quiet line above it. Show no steps for a plain answer and a single line for one or two. Keep a longer list open at its latest five steps while the reply works, and fold it into **Worked for …** when it ends. Give every step a verb, a target and a status word. The composer keeps its place. While a reply works it offers **Stop**, and once something is typed also Send and the other way to send it, **Queue** or **Add now**. |
| [Thinking level](apps/web/components/chat-effort-select.tsx) | A quiet select beside the attachment button says how hard the next reply thinks: **Auto · Instant**, or only **Auto** on phones. Each choice has one line of explanation. Say in the steps when and why SignLoop raised the level. When its owner decides, put the offer below the reply as a card with **Think longer** filled and **Keep Instant** outlined. |
| [Owner requests](apps/web/components/chat-turn-owner.tsx) | Put a question, a request for approval or a plan at the end of the reply that asks, as a card with one filled action. Show the whole operation: what is changed or sent, where, what it replaces and when the request expires. Name the refusal as plainly as the approval. A bar above the composer says that the reply waits, and **Review** moves the focus to the card. List what was done under the reply in words. |
| [Files of a reply](apps/web/components/chat-artifacts.tsx) | List each below the answer: name, kind in words, size, version and one status word with its icon, **Draft**, **Checked**, **Not checked** or **Untrusted file**. **Checked** is about the file, never its numbers, and a line below says so. Keep **Preview** and **Download** in sight and the rest under More. A [preview](apps/web/components/chat-artifact-preview.tsx) opens beside the chat from `xl` (28rem) and over it on smaller screens, says what it leaves out, and gives the focus back when it closes. A message about one version carries it as a removable chip above its text. |
| [Chat list](apps/web/components/dashboard.tsx) | Under a chat’s title, say in words how its newest reply stands in place of the message count: **Working**, **Needs you**, **New reply** with a copper dot, or **Couldn’t finish**. The chat on screen shows only its work. While the sidebar is closed, its button carries the dot. The tab’s title counts the chats with news. |
| [Queue](apps/web/components/chat-queue.tsx) | Keep waiting messages in one quiet panel above the composer, folded to **Queued · n** on phones. Say why the first one has not been sent. |
| Model menu | Show the active model on the trigger. Separate OpenRouter from the primary choices, check the current model and show refresh or failure feedback in the menu. |
| [Contracts and projects](apps/web/components/workspace-collection.tsx) | Grid and list share the same results. Preserve search and filters when switching. At a list width of 36rem or less, move metadata below the title so the sidebar never squeezes out the name. |
| [Contract filters](apps/web/components/contract-search.tsx) | Keep search visible. Group Status, Added and Decisions behind **Filters** on phones and show the active count. Keep native select behaviour on touch devices. |
| [Project detail](apps/web/app/projects/%5Bid%5D/page.tsx) | Separate the contract being analysed from its supporting documents. Stack the two panels on small screens and place them side by side from `lg`. |
| [Reports](apps/web/components/contract-sections-nav.tsx) | The sample and saved reports share a numbered outline. Use a sticky 240px column from `lg` and a **Sections** menu on narrower screens. Mark the current section with a copper rule. Following a link expands and focuses the target. |
| [Report actions](apps/web/components/contract-header-actions.tsx) | Keep source text and comparison easy to reach. Group download and print under **Export**. Keep re-analysis and deletion under **More**, separated by a divider. |
| [Settings](apps/web/app/settings/page.tsx) | Stack descriptions and controls on phones and align them in two columns from `md`. Show usage with its reset time. Group export and account deletion separately from preferences. Say which choices count for one browser only, and why a disabled one cannot be used. |

### Implementation and review

[Global CSS](apps/web/app/globals.css) defines the theme variables, radii, shared surfaces and responsive layouts. [Tailwind v3](apps/web/tailwind.config.ts) maps semantic utilities to them using `color-mix()` for opacity modifiers. Keep Tailwind’s stock spacing scale, where `p-6` is 24px. Merge overrides with [`cn()`](apps/web/lib/utils.ts) to preserve custom type and radius classes. WorkOS manages its hosted sign-in forms separately.

When changing shared components, check both themes, keyboard focus, reduced motion and narrow screens. Try a long filename, an open sidebar, a selected filter and a report link into a collapsed section.

The [contrast tests](apps/web/lib/theme-contrast.test.ts) read the CSS values directly. The [public accessibility checks](apps/web/e2e/a11y.spec.ts) scan both themes. The [smoke tests](apps/web/e2e/smoke.spec.ts) exercise tour navigation and the [sample report tests](apps/web/e2e/sample.spec.ts) check section links, disclosures and exports.

## Design references

The original [Dala style reference](https://styles.refero.design/style/e5f5f8cf-e68d-4ed1-bbf5-6b67569af648) inspired the particle animation and alternating layouts. Its legacy token names remain in the theme for compatibility. Use the SignLoop palette and controls above for new work.

| Refero example | What it informed |
| --- | --- |
| [xAI](https://refero.design/pages/a7d91c65-9799-4a3a-a558-3ef31a068772) | Balance between the hero illustration and headline |
| [Claude](https://refero.design/pages/f42e56ca-6f9d-45b8-b501-ce30add0f259) | Composer hierarchy and model selection |
| [Linear](https://refero.design/pages/a952c8f5-b355-4505-97e7-3a9c8254a949) | Sidebar density and report navigation |
| [Copy.ai](https://refero.design/pages/25909f2e-2941-4685-8920-04a5c558a8cc) | Document grids and lists |
| [Stripe](https://refero.design/pages/a68d654e-eb56-4a6a-be35-b63eb5d7a90d) | Compact filters and selected states |
| [Synthesia](https://refero.design/pages/53aa84e9-54df-482f-a98f-55d6ec29ad42) | File selection and upload dialogs |
| [OpenAI](https://refero.design/pages/a81bb53c-e070-48c3-82d5-34b2eb1e561e) | Grouped preferences and usage display |
