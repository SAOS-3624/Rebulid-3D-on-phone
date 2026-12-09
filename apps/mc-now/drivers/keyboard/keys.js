/**
 * keys.js — 键名 → Windows 虚拟键码（VK）。**这张表只在 JS 里有一份**，host.ps1 只收数字。
 *
 * 为什么不在 PowerShell 里再放一张：两张表一定会分叉，然后"按 W 结果按出 Q"这种问题
 * 在游戏里才被发现。这里可以单测，改一处就够。
 *
 * 键名大小写不敏感；`ctrl` / `control`、`esc` / `escape`、`del` / `delete` 这类同义词都认。
 */

/** 需要 KEYEVENTF_EXTENDEDKEY 的键（方向键、Ins/Del/Home/End/PgUp/PgDn、小键盘、Win）。 */
export const EXTENDED = new Set([
  0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2d, 0x2e,
  0x5b, 0x5c, 0x5d, 0x6a, 0x6b, 0x6d, 0x6e, 0x6f, 0x90, 0x2c,
]);

/** 修饰键：按下要"按住"，松开要逆序。 */
export const MODIFIERS = new Set(['ctrl', 'shift', 'alt', 'win']);

const NAMED = {
  // 通用
  space: 0x20,
  enter: 0x0d,
  return: 0x0d,
  tab: 0x09,
  esc: 0x1b,
  escape: 0x1b,
  backspace: 0x08,
  delete: 0x2e,
  del: 0x2e,
  insert: 0x2d,
  ins: 0x2d,
  home: 0x24,
  end: 0x23,
  pageup: 0x21,
  pgup: 0x21,
  pagedown: 0x22,
  pgdn: 0x22,
  up: 0x26,
  arrowup: 0x26,
  down: 0x28,
  arrowdown: 0x28,
  left: 0x25,
  arrowleft: 0x25,
  right: 0x27,
  arrowright: 0x27,
  // 修饰 / 锁定
  ctrl: 0x11,
  control: 0x11,
  shift: 0x10,
  alt: 0x12,
  win: 0x5b,
  meta: 0x5b,
  lwin: 0x5b,
  rwin: 0x5c,
  apps: 0x5d,
  menu: 0x5d,
  capslock: 0x14,
  numlock: 0x90,
  scrolllock: 0x91,
  printscreen: 0x2c,
  prtsc: 0x2c,
  pause: 0x13,
  // 符号（US 布局）
  minus: 0xbd,
  equal: 0xbb,
  comma: 0xbc,
  period: 0xbe,
  slash: 0xbf,
  semicolon: 0xba,
  quote: 0xde,
  bracketleft: 0xdb,
  bracketright: 0xdd,
  backslash: 0xdc,
  grave: 0xc0,
  backtick: 0xc0,
  // 小键盘
  numpad0: 0x60, numpad1: 0x61, numpad2: 0x62, numpad3: 0x63, numpad4: 0x64,
  numpad5: 0x65, numpad6: 0x66, numpad7: 0x67, numpad8: 0x68, numpad9: 0x69,
  numpadmultiply: 0x6a, numpadadd: 0x6b, numpadsubtract: 0x6d, numpaddecimal: 0x6e, numpaddivide: 0x6f,
};

/**
 * @param {string} name
 * @returns {{vk:number, name:string, extended:boolean, modifier:boolean}|null}
 */
export function parseKey(name) {
  if (typeof name !== 'string') return null;
  const raw = name.trim();
  if (!raw) return null;
  const key = raw.toLowerCase();

  let vk = null;
  if (NAMED[key] != null) {
    vk = NAMED[key];
  } else if (key.length === 1) {
    const ch = key.charCodeAt(0);
    if (ch >= 97 && ch <= 122) vk = ch - 32;                 // a–z → A–Z
    else if (ch >= 48 && ch <= 57) vk = ch;                   // 0–9
    else {
      const shiftSymbols = { '`': 0xc0, '-': 0xbd, '=': 0xbb, '[': 0xdb, ']': 0xdd, '\\': 0xdc, ';': 0xba, "'": 0xde, ',': 0xbc, '.': 0xbe, '/': 0xbf };
      vk = shiftSymbols[key] ?? null;
    }
  } else if (/^f([1-9]|1[0-9]|2[0-4])$/.test(key)) {
    vk = 0x70 + (Number(key.slice(1)) - 1);                    // F1–F24
  }

  if (vk == null) return null;
  const canonical = Object.entries(NAMED).find(([, v]) => v === vk)?.[0] ?? raw;
  return {
    vk,
    name: canonical,
    extended: EXTENDED.has(vk),
    modifier: MODIFIERS.has(key),
  };
}

/**
 * `ctrl+shift+esc` → 依次按下的键（修饰在前）。
 * 只认一个非修饰键；两个就报错 —— 那说明调用方想表达的不是"组合键"。
 */
export function parseCombo(expr) {
  if (typeof expr !== 'string') return null;
  const parts = expr.split('+').map((s) => s.trim()).filter(Boolean);
  if (!parts.length || parts.length > 4) return null;
  const keys = [];
  for (const part of parts) {
    const k = parseKey(part);
    if (!k) return null;
    keys.push(k);
  }
  const mains = keys.filter((k) => !k.modifier);
  if (mains.length !== 1) return null;
  // 修饰键排在前面，主键最后
  return [...keys.filter((k) => k.modifier), ...mains];
}

/** 给日志用：`{vk:87}` → `w`。不认识的返回 `vk:87`。 */
export function keyName(vk) {
  const hit = Object.entries(NAMED).find(([, v]) => v === vk);
  if (hit) return hit[0];
  if (vk >= 0x41 && vk <= 0x5a) return String.fromCharCode(vk).toLowerCase();
  if (vk >= 0x30 && vk <= 0x39) return String.fromCharCode(vk);
  return `vk:${vk}`;
}
