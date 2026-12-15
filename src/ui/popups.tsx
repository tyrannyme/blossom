import { keys } from "./keys";
import { Check, ChevronDown } from "lucide-react";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";

const SCREEN_MARGIN = 8;
const POPUP_GAP = 6;

let leaving: HTMLElement | null = null;

/**
 * Puts focus back where the keyboard left it once something that took it closes. Never after a
 * mouse or pen, since a focused button would catch the next press of Space.
 */
function useFocusReturn(): void {
  useLayoutEffect(() => {
    const at = document.activeElement;
    // A menu that opens a dialog passes on where it was opened from.
    const from = at === document.body ? leaving : at;
    if (!(from instanceof HTMLElement) || (from !== leaving && !from.matches(":focus-visible")))
      return undefined;
    return () => {
      leaving = from;
      requestAnimationFrame(() => {
        leaving = null;
        const at = document.activeElement;
        if (from.isConnected && (at === null || at === document.body)) from.focus();
      });
    };
  }, []);
}

/** Keeps Tab inside something modal. Returns what its keydown handler has to call. */
export function useFocusInside(
  root: RefObject<HTMLElement | null>,
): (event: KeyboardEvent<HTMLElement>) => void {
  useFocusReturn();
  useEffect(() => {
    const element = root.current;
    // Focus has to come inside, or Escape goes to whatever was behind the dialog.
    (element?.querySelector<HTMLElement>("[data-autofocus]:not(:disabled)") ?? element)?.focus();
  }, [root]);
  return (event) => {
    const element = root.current;
    // A popup opened from here sits elsewhere in the page, and looks after its own keys.
    if (event.key !== "Tab" || element?.contains(event.target as Node) !== true) return;
    const stops = [
      ...element.querySelectorAll<HTMLElement>(
        "a[href], button:not(:disabled), input:not(:disabled), textarea, select, [tabindex='0']",
      ),
    ].filter((stop) => stop.tabIndex >= 0 && stop.getClientRects().length > 0);
    const edge = event.shiftKey ? stops[0] : stops.at(-1);
    if (stops.length > 0 && event.target !== edge && event.target !== element) return;
    event.preventDefault();
    (event.shiftKey ? stops.at(-1) : stops[0])?.focus();
  };
}

/** Closes on a press anywhere else, and leaves that press to do whatever it was going to do. */
function useOutsidePress(
  active: boolean,
  inside: readonly React.RefObject<HTMLElement | null>[],
  onClose: () => void,
): void {
  useEffect(() => {
    if (!active) return undefined;
    const press = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && inside.some((ref) => ref.current?.contains(target))) return;
      // A menu bar title does its own opening and closing.
      if (target instanceof Element && target.closest("[data-menu-title], .popup-list") !== null) {
        return;
      }
      onClose();
    };
    window.addEventListener("pointerdown", press, true);
    return () => window.removeEventListener("pointerdown", press, true);
    // The refs are stable, and `onClose` only needs to be current when a press arrives.
  }, [active, inside, onClose]);
}

// Menus

export type MenuLine =
  | "separator"
  | {
      readonly label: string;
      readonly icon?: ReactNode;
      readonly shortcut?: string;
      readonly disabled?: boolean;
      readonly danger?: boolean;
      readonly onSelect: () => void;
    };

export function Menu({
  x,
  y,
  label,
  lines,
  header,
  onClose,
}: {
  readonly x: number;
  readonly y: number;
  readonly label: string;
  readonly lines: readonly MenuLine[];
  /** Controls that belong above the commands, such as a size or some colors. */
  readonly header?: ReactNode;
  readonly onClose: () => void;
}): JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState({ left: x, top: y });
  useFocusReturn();
  useOutsidePress(true, [root], onClose);

  useLayoutEffect(() => {
    const element = root.current;
    if (element === null) return;
    setPlace({
      left: Math.max(
        SCREEN_MARGIN,
        Math.min(x, window.innerWidth - element.offsetWidth - SCREEN_MARGIN),
      ),
      top: Math.max(
        SCREEN_MARGIN,
        Math.min(y, window.innerHeight - element.offsetHeight - SCREEN_MARGIN),
      ),
    });
    element.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [x, y]);

  useEffect(() => {
    const leave = () => onClose();
    window.addEventListener("blur", leave);
    window.addEventListener("resize", leave);
    return () => {
      window.removeEventListener("blur", leave);
      window.removeEventListener("resize", leave);
    };
  }, [onClose]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    const direction = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (direction === undefined) return;
    event.preventDefault();
    const items = [
      ...(root.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []),
    ];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(at + direction + items.length) % items.length]?.focus();
  };

  return createPortal(
    <div
      ref={root}
      className="menu"
      role="menu"
      aria-label={label}
      style={{ ...place, transformOrigin: `${x - place.left}px ${y - place.top}px` }}
      onKeyDown={onKeyDown}
      onContextMenu={(event) => event.preventDefault()}
    >
      {header}
      {lines.map((line, index) =>
        line === "separator" ? (
          // A separator has no identity beyond where it is.
          // eslint-disable-next-line react/no-array-index-key
          <hr key={index} />
        ) : (
          <button
            key={line.label}
            type="button"
            role="menuitem"
            disabled={line.disabled}
            data-danger={line.danger}
            onClick={() => {
              onClose();
              line.onSelect();
            }}
          >
            <span className="menu-icon">{line.icon}</span>
            <span className="menu-label">{line.label}</span>
            {line.shortcut !== undefined && <kbd>{keys(line.shortcut)}</kbd>}
          </button>
        ),
      )}
    </div>,
    document.body,
  );
}

// Lists anchored to a control

function useAnchoredPlace(
  open: boolean,
  anchor: React.RefObject<HTMLElement | null>,
  list: React.RefObject<HTMLElement | null>,
  dependency: unknown,
): React.CSSProperties {
  const [place, setPlace] = useState<React.CSSProperties>({ visibility: "hidden" });

  useLayoutEffect(() => {
    if (!open) return undefined;
    const update = () => {
      const from = anchor.current?.getBoundingClientRect();
      const element = list.current;
      if (from === undefined || element === null) return;
      const below = window.innerHeight - from.bottom - POPUP_GAP - SCREEN_MARGIN;
      const above = from.top - POPUP_GAP - SCREEN_MARGIN;
      const width = Math.max(from.width, 240);
      const left = Math.max(
        SCREEN_MARGIN,
        Math.min(from.left, window.innerWidth - width - SCREEN_MARGIN),
      );
      const natural = element.scrollHeight;
      const downward = natural <= below || below >= above;
      const maxHeight = Math.min(natural, Math.max(120, downward ? below : above));
      setPlace({
        left,
        width,
        maxHeight,
        top: downward ? from.bottom + POPUP_GAP : from.top - POPUP_GAP - maxHeight,
        transformOrigin: downward ? "top left" : "bottom left",
      });
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [open, anchor, list, dependency]);

  return place;
}

export interface SelectOption<Value> {
  readonly value: Value;
  readonly label: string;
}

/** A dropdown that looks like the rest of the app, which the browser's own cannot be made to. */
export function Select<Value extends string | number>({
  label,
  value,
  display,
  disabled,
  options,
  onChange,
}: {
  readonly disabled?: boolean;
  readonly label: string;
  readonly value: Value;
  /** Shown instead of the value, for several things that do not all agree. */
  readonly display?: string;
  readonly options: readonly SelectOption<Value>[];
  readonly onChange: (value: Value) => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const place = useAnchoredPlace(open, trigger, list, options.length);
  useOutsidePress(open, [trigger, list], () => setOpen(false));
  const chosen = options.find((option) => option.value === value);

  const show = () => {
    setActive(
      Math.max(
        0,
        options.findIndex((option) => option.value === value),
      ),
    );
    setOpen(true);
  };
  const choose = (index: number) => {
    const option = options[index];
    if (option !== undefined) onChange(option.value);
    setOpen(false);
    trigger.current?.focus();
  };

  useLayoutEffect(() => {
    if (open) {
      list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
    }
  }, [open, active]);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (!open) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) {
        event.preventDefault();
        show();
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      choose(active);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((active + step + options.length) % options.length);
    } else if (event.key === "Tab") {
      setOpen(false);
    }
  };

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="select-trigger"
        disabled={disabled}
        role="combobox"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={onKeyDown}
      >
        <span>{display ?? chosen?.label ?? String(value)}</span>
        <ChevronDown size={16} strokeWidth={1.75} data-open={open} />
      </button>
      {open &&
        createPortal(
          <div
            ref={list}
            id={id}
            className="popup-list"
            role="listbox"
            aria-label={label}
            style={place}
          >
            {options.map((option, index) => (
              <div
                key={option.value}
                role="option"
                data-index={index}
                data-active={index === active}
                aria-selected={option.value === value}
                onPointerEnter={() => setActive(index)}
                onClick={() => choose(index)}
              >
                <span>{option.label}</span>
                {option.value === value && <Check size={15} strokeWidth={2} />}
              </div>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}

export interface ComboOption {
  readonly id: string;
  readonly name: string;
  /** Shown at the right, and left out for an option with nothing to say. */
  readonly detail?: string;
  readonly group: string;
}

/** Sixty models is too many to read through, so typing narrows the list. */
export function Combobox({
  label,
  value,
  display,
  options,
  placeholder,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly display: string;
  readonly options: readonly ComboOption[];
  readonly placeholder: string;
  readonly onChange: (id: string) => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  /** Null until the artist types, so opening the list shows everything in it. */
  const [query, setQuery] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const anchor = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();

  const needle = (query ?? "").trim().toLowerCase();
  const shown = options.filter(
    ({ name, id: optionId }) =>
      needle === "" ||
      name.toLowerCase().includes(needle) ||
      optionId.toLowerCase().includes(needle),
  );
  const place = useAnchoredPlace(open, anchor, list, shown.length);

  const close = () => {
    setOpen(false);
    setQuery(null);
  };
  useOutsidePress(open, [anchor, list], close);

  const show = () => {
    setQuery(null);
    setActive(
      Math.max(
        0,
        options.findIndex((option) => option.id === value),
      ),
    );
    setOpen(true);
  };
  const choose = (index: number) => {
    const option = shown[index];
    if (option !== undefined) onChange(option.id);
    close();
    input.current?.blur();
  };

  useLayoutEffect(() => {
    if (open) {
      list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
    }
  }, [open, active, shown.length]);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      input.current?.blur();
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (open) choose(active);
      else show();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        show();
        return;
      }
      const step = event.key === "ArrowDown" ? 1 : -1;
      if (shown.length > 0) setActive((active + step + shown.length) % shown.length);
    } else if (event.key === "Tab") {
      close();
    }
  };

  let group: string | null = null;
  return (
    <div ref={anchor} className="combobox" data-open={open}>
      <input
        ref={input}
        type="text"
        role="combobox"
        aria-label={label}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-autocomplete="list"
        autoComplete="off"
        spellCheck={false}
        placeholder={placeholder}
        value={query ?? display}
        onFocus={(event) => {
          event.target.select();
          if (!open) show();
        }}
        onPointerDown={() => {
          if (!open && document.activeElement === input.current) show();
        }}
        onChange={(event) => {
          setQuery(event.target.value);
          setActive(0);
          setOpen(true);
        }}
        onKeyDown={onKeyDown}
      />
      <ChevronDown size={16} strokeWidth={1.75} data-open={open} />
      {open &&
        createPortal(
          <div
            ref={list}
            id={id}
            className="popup-list"
            role="listbox"
            aria-label={label}
            style={place}
            // Pressing the list must not blur the input, which would look like leaving it.
            onPointerDown={(event) => event.preventDefault()}
          >
            {shown.length === 0 && <p className="popup-empty">No model matches that.</p>}
            {shown.map((option, index) => {
              const heading = option.group === group ? null : option.group;
              group = option.group;
              return (
                <div key={option.id} className="popup-row">
                  {heading !== null && <p className="popup-heading">{heading}</p>}
                  <div
                    role="option"
                    data-index={index}
                    data-active={index === active}
                    aria-selected={option.id === value}
                    onPointerEnter={() => setActive(index)}
                    onClick={() => choose(index)}
                  >
                    <span>{option.name}</span>
                    {option.detail !== undefined && <small>{option.detail}</small>}
                    {option.id === value && <Check size={15} strokeWidth={2} />}
                  </div>
                </div>
              );
            })}
          </div>,
          document.body,
        )}
    </div>
  );
}

export function Switch({
  label,
  checked,
  disabled,
  onChange,
}: {
  readonly label: string;
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly onChange: (checked: boolean) => void;
}): JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      className="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="switch-track" aria-hidden="true">
        <span />
      </span>
      {label}
    </button>
  );
}

export function Dialog({
  title,
  onClose,
  clear = false,
  children,
}: {
  readonly title: string;
  readonly onClose: () => void;
  /** Leaves the painting plainly visible, for choices judged against it. */
  readonly clear?: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  const keepFocus = useFocusInside(root);

  return createPortal(
    <div
      className="dialog-backdrop"
      data-clear={clear}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={root}
        className="dialog"
        role="dialog"
        tabIndex={-1}
        aria-modal="true"
        aria-label={title}
        onKeyDown={(event) => {
          event.stopPropagation();
          keepFocus(event);
          if (event.key === "Escape") {
            event.preventDefault();
            onClose();
          }
        }}
      >
        <h2>{title}</h2>
        {children}
      </div>
    </div>,
    document.body,
  );
}

/** A small floating panel attached to a control. */
export function Popover({
  anchor,
  side,
  label,
  onClose,
  children,
}: {
  readonly anchor: React.RefObject<HTMLElement | null>;
  readonly side: "right" | "below" | "above";
  readonly label: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
}): JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<React.CSSProperties>({ visibility: "hidden" });
  useOutsidePress(true, [root, anchor], onClose);

  useLayoutEffect(() => {
    const from = anchor.current?.getBoundingClientRect();
    const element = root.current;
    if (from === undefined || element === null) return;
    const { offsetWidth: width, offsetHeight: height } = element;
    let left = from.left;
    let top = from.bottom + POPUP_GAP;
    let transformOrigin = "top left";
    if (side === "right") {
      transformOrigin = "left center";
      left = from.right + POPUP_GAP;
      top = from.top;
    } else if (side === "above") {
      top = from.top - POPUP_GAP - height;
      transformOrigin = "bottom right";
    }
    setPlace({
      left: Math.max(SCREEN_MARGIN, Math.min(left, window.innerWidth - width - SCREEN_MARGIN)),
      top: Math.max(SCREEN_MARGIN, Math.min(top, window.innerHeight - height - SCREEN_MARGIN)),
      transformOrigin,
    });
  }, [anchor, side]);

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Only this closes, and not a dialog or panel it was opened from.
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  return createPortal(
    <div ref={root} className="popover" role="dialog" aria-label={label} style={place}>
      {children}
    </div>,
    document.body,
  );
}

/** A number to type exactly, next to the slider that gets you close. */
export function NumberField({
  label,
  value,
  min,
  max,
  suffix = "",
  onCommit,
}: {
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly suffix?: string;
  readonly onCommit: (value: number) => void;
}): JSX.Element {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const parsed = Number.parseFloat(draft);
    setDraft(null);
    if (Number.isFinite(parsed)) onCommit(Math.max(min, Math.min(max, parsed)));
  };
  return (
    <span className="number-field">
      <input
        type="text"
        inputMode="numeric"
        aria-label={`${label} value`}
        value={draft ?? String(value)}
        onFocus={(event) => event.target.select()}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Enter") event.currentTarget.blur();
          else if (event.key === "Escape") {
            setDraft(null);
            event.currentTarget.blur();
          }
        }}
      />
      {suffix}
    </span>
  );
}
