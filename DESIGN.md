# Cauldet design

Cauldet uses warm paper, dark ink and a campus-red accent. Discovery puts the question, outcome prices and trading activity on the first screen. Cards are links or independent surfaces. Related data stays in the same surface.

- **Color.** Use the variables in public/styles.css for the canvas, surface, text, borders, focus and semantic colors. Show words or signs alongside semantic colors.
- **Theme.** Follow the device color preference on first visit. The sun and moon button in the header switches themes and saves the choice in the browser. Use theme tokens for cards, form controls, charts and focus rings.
- **Type.** Use Hanken Grotesk with the system sans-serif fallback and tabular numerals. Page titles are 29–42 px, card questions 18 px, section labels 16 px and secondary data 13 px.
- **Spacing and shape.** Use the spacing scale from 4 to 48 px. Small tags use 7 px corners, controls 10 px, and panels 14 px. Reserve larger corners for floating or modal surfaces.
- **Responsive layout.** The header wraps into a horizontally scrollable navigation strip below 960 px. Market columns stack below 760 px, with trading first. Keep market questions and outcome names readable at 375 px.
- **Motion.** Use 120 ms press feedback and 190 ms selection changes. The selection indicator clips two independently transitioning edges. The trailing edge waits 38 ms in the direction of travel. The easing samples a critically damped spring with zero overshoot, with a cubic ease-out fallback. Transitions retarget live, and reduced motion updates the selection in place. Keep navigation, trades and chart updates immediate. Use the sticky header's translucent material only when blur is supported.
- **Disclosures.** Use a trailing plus that becomes a minus when expanded. Keep the native disclosure semantics and visible keyboard focus. For pointer input, reveal content with the existing 190 ms ease-out and retarget on reversal. Keyboard and reduced-motion changes take effect immediately. The account widget opens from the avatar and name and uses the existing action surface.
- **Accessibility.** Keep native form controls, visible focus, descriptive names for icon controls, status announcements and text equivalents for trading colors and charts. Preserve meaningful empty and error states.
- **Content.** Keep market data above the fold. Avoid decorative charts, gradients, labels, imagery and repeated headings. Use the same layout and typography for account and group tools.

Interaction references include Apple's [Designing Fluid Interfaces](https://developer.apple.com/videos/play/wwdc2018/803/) and [Meet Liquid Glass](https://developer.apple.com/videos/play/wwdc2025/219/), [Animations.dev](https://animations.dev/), [Motion](https://motion.dev/), [Polymarket](https://polymarket.com/) and [Neostake](https://www.neostake.de/).
