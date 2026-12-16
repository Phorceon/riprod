/**
 * Keysym-style chord parser and normalizer for open-cua.
 * Supports X-keysym names (Return, Control_L+a, KP_0, Super_L+d),
 * friendly aliases (Ctrl, Alt, Shift, Win, Enter, Esc, ArrowDown/Down),
 * and function keys F1-F24.
 */

export const KEY_ALIASES: Readonly<Record<string, string>> = {
  ctrl: "Control_L",
  control: "Control_L",
  control_l: "Control_L",
  lctrl: "Control_L",
  control_r: "Control_R",
  rctrl: "Control_R",

  alt: "Alt_L",
  alt_l: "Alt_L",
  lalt: "Alt_L",
  option: "Alt_L",
  alt_r: "Alt_R",
  ralt: "Alt_R",

  shift: "Shift_L",
  shift_l: "Shift_L",
  lshift: "Shift_L",
  shift_r: "Shift_R",
  rshift: "Shift_R",

  win: "Super_L",
  windows: "Super_L",
  meta: "Super_L",
  cmd: "Super_L",
  command: "Super_L",
  super: "Super_L",
  super_l: "Super_L",
  super_r: "Super_R",

  enter: "Return",
  return: "Return",
  esc: "Escape",
  escape: "Escape",
  tab: "Tab",
  space: "space",
  " ": "space",
  backspace: "BackSpace",
  bs: "BackSpace",
  del: "Delete",
  delete: "Delete",
  ins: "Insert",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "Page_Up",
  page_up: "Page_Up",
  pgup: "Page_Up",
  pagedown: "Page_Down",
  page_down: "Page_Down",
  pgdn: "Page_Down",

  up: "Up",
  arrowup: "Up",
  down: "Down",
  arrowdown: "Down",
  left: "Left",
  arrowleft: "Left",
  right: "Right",
  arrowright: "Right",

  capslock: "Caps_Lock",
  caps_lock: "Caps_Lock",
  numlock: "Num_Lock",
  num_lock: "Num_Lock",
  scrolllock: "Scroll_Lock",
  scroll_lock: "Scroll_Lock",
  printscreen: "Print",
  print: "Print",
  pause: "Pause",
  menu: "Menu",
  apps: "Menu",

  plus: "plus",
  minus: "minus",
  period: "period",
  comma: "comma",
  slash: "slash",
  backslash: "backslash",
  semicolon: "semicolon",
  apostrophe: "apostrophe",
  grave: "grave",
  bracketleft: "bracketleft",
  bracketright: "bracketright",
  equal: "equal",
};

const MODIFIER_SET = new Set([
  "Control_L",
  "Control_R",
  "Alt_L",
  "Alt_R",
  "Shift_L",
  "Shift_R",
  "Super_L",
  "Super_R",
]);

export interface ParsedKeyChord {
  normalized: string;
  modifiers: string[];
  key: string;
}

export function normalizeKeyToken(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Empty key token in chord");
  }
  const lower = trimmed.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(KEY_ALIASES, lower)) {
    return KEY_ALIASES[lower];
  }
  const fnMatch = /^f([1-9]|1[0-9]|2[0-4])$/i.exec(trimmed);
  if (fnMatch) {
    return `F${fnMatch[1]}`;
  }
  const kpMatch = /^kp_([0-9]|enter|add|subtract|multiply|divide|decimal)$/i.exec(trimmed);
  if (kpMatch) {
    const suffix = kpMatch[1];
    return `KP_${suffix.length === 1 ? suffix : suffix[0].toUpperCase() + suffix.slice(1).toLowerCase()}`;
  }
  if (trimmed.length === 1) {
    return trimmed;
  }
  throw new Error(`Unsupported key token: "${trimmed}"`);
}

export function parseKeyChord(chord: string): ParsedKeyChord {
  if (typeof chord !== "string" || chord.trim().length === 0) {
    throw new Error("Key chord must be a non-empty string");
  }
  // Handle literal "+" as main key when written like "Control_L++" or "+"
  const raw = chord.trim();
  if (raw === "+") {
    return { normalized: "plus", modifiers: [], key: "plus" };
  }
  const parts: string[] = [];
  let buf = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "+") {
      if (buf.length === 0 && i === raw.length - 1) {
        parts.push("plus");
      } else {
        parts.push(buf);
        buf = "";
      }
    } else {
      buf += ch;
    }
  }
  if (buf.length > 0) {
    parts.push(buf);
  }
  const tokens = parts.map(normalizeKeyToken);
  if (tokens.length === 0) {
    throw new Error(`Invalid key chord: "${chord}"`);
  }
  const key = tokens[tokens.length - 1];
  const modifiers = tokens.slice(0, -1);
  for (const mod of modifiers) {
    if (!MODIFIER_SET.has(mod)) {
      throw new Error(`Non-modifier key "${mod}" cannot appear as modifier in chord "${chord}"`);
    }
  }
  const dedupMods = Array.from(new Set(modifiers));
  return {
    normalized: [...dedupMods, key].join("+"),
    modifiers: dedupMods,
    key,
  };
}
