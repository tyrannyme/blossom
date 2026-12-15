const isApple = /Mac|iPhone|iPad/.test(navigator.platform);

/** A shortcut as this keyboard writes it. Everything that works with Ctrl works with Command. */
export function keys(shortcut: string): string {
  if (!isApple) return shortcut;
  return shortcut
    .replace("Ctrl Y", "⇧⌘Z")
    .replaceAll("Ctrl Shift ", "⇧⌘")
    .replaceAll("Ctrl ⇧ ", "⇧⌘")
    .replaceAll("Ctrl ", "⌘")
    .replaceAll("Alt", "Option");
}
