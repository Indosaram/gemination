import { describe, expect, test } from "bun:test";
import { getDashboardI18nJs, getDashboardJs, renderDashboardHtml } from "../src/dashboard.ts";

type Dict = Record<string, string>;

function loadI18n(): {
  locales: string[];
  labels: Dict;
  t: (key: string, params?: Record<string, unknown>) => string;
  has: (key: string) => boolean;
  setLocale: (locale: string) => string;
  getLocale: () => string;
  htmlLang: () => string;
  detectLocale: () => string;
  applyStatic: (root: unknown) => void;
  dicts: Record<string, Dict>;
} {
  const raw = getDashboardI18nJs();
  // Surface the internal dictionaries to the test only; the shipped file is unchanged.
  const src = raw.replace("activeLocale = detectLocale();", "window.__DICT__ = DICT;\n  activeLocale = detectLocale();");
  const document = {
    documentElement: { attrs: {} as Record<string, string>, setAttribute(k: string, v: string) { this.attrs[k] = v; } },
    addEventListener() {},
    querySelectorAll() {
      return [];
    },
    getElementById() {
      return null;
    },
  };
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, String(v)),
    removeItem: (k: string) => void storage.delete(k),
  };
  const win: Record<string, unknown> = {};
  const initFn = new Function(
    "window",
    "document",
    "localStorage",
    "navigator",
    `${src}\nreturn { api: window.GeminationI18n, dicts: window.__DICT__ };`,
  );
  const loaded = initFn(win, document, localStorage, { language: "en-US" }) as {
    api: Omit<ReturnType<typeof loadI18n>, "dicts">;
    dicts: Record<string, Dict>;
  };
  return { ...loaded.api, dicts: loaded.dicts };
}

const I18N = loadI18n();
const DICTS = I18N.dicts;
const KO_DICT = DICTS.ko ?? {};
const KO_KEYS = Object.keys(KO_DICT);

function entry(locale: string, key: string): string {
  const value = DICTS[locale]?.[key];
  if (value === undefined) throw new Error(`Missing i18n key "${key}" for locale "${locale}"`);
  return value;
}

function stripPlaceholders(value: string): string {
  return value.replace(/\{\w+\}/g, "");
}

describe("Studio i18n dictionaries", () => {
  test("ships exactly the four supported locales", () => {
    expect(I18N.locales).toEqual(["ko", "en", "zh-TW", "zh-CN"]);
    expect(Object.keys(DICTS).sort()).toEqual(["en", "ko", "zh-CN", "zh-TW"]);
  });

  test("every locale defines the same key set as Korean", () => {
    for (const locale of I18N.locales) {
      const table = DICTS[locale];
      expect(table).toBeDefined();
      const keys = Object.keys(table ?? {});
      expect(keys.sort()).toEqual([...KO_KEYS].sort());
      expect(keys.length).toBe(KO_KEYS.length);
    }
  });

  test("no locale has an empty translation", () => {
    for (const locale of I18N.locales) {
      for (const key of KO_KEYS) {
        expect(entry(locale, key).trim().length).toBeGreaterThan(0);
      }
    }
  });

  test("placeholders match the Korean source for every key", () => {
    const placeholders = (value: string) => [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? "").sort();
    for (const locale of I18N.locales) {
      for (const key of KO_KEYS) {
        expect([key, placeholders(entry(locale, key))]).toEqual([key, placeholders(entry("ko", key))]);
      }
    }
  });

  test("translated locales contain no leftover Hangul", () => {
    for (const locale of ["en", "zh-TW", "zh-CN"]) {
      const leftovers = KO_KEYS.filter((key) => /[\uAC00-\uD7A3]/.test(entry(locale, key)));
      expect(leftovers).toEqual([]);
    }
  });

  test("simplified and traditional Chinese use their own character sets", () => {
    // A cheap sanity check: zh-CN must not contain the Taiwan-only forms used in zh-TW.
    const taiwanOnly = ["選單", "資料夾", "設定", "連線", "網址", "檔案"];
    const zhCnValues = Object.values(DICTS["zh-CN"] ?? {});
    const leaked = taiwanOnly.filter((word) => zhCnValues.some((v) => v.includes(word)));
    expect(leaked).toEqual([]);
  });
});

describe("Studio i18n runtime", () => {
  test("t() interpolates named parameters", () => {
    I18N.setLocale("en");
    expect(I18N.t("settings.service.label", { label: "com.x", path: "/p" })).toBe("Service label: com.x (/p)");
    I18N.setLocale("zh-TW");
    expect(I18N.t("settings.service.label", { label: "com.x", path: "/p" })).toBe("服務標籤：com.x（/p）");
  });

  test("t() falls back to English then to the key itself", () => {
    I18N.setLocale("en");
    expect(I18N.t("totally.unknown.key")).toBe("totally.unknown.key");
    expect(I18N.has("totally.unknown.key")).toBe(false);
    expect(I18N.has("nav.workspace")).toBe(true);
  });

  test("setLocale preserves active locale when given unsupported input and reports html lang", () => {
    I18N.setLocale("ko");
    I18N.setLocale("fr");
    expect(I18N.getLocale()).toBe("ko");
    I18N.setLocale("en");
    I18N.setLocale("fr");
    expect(I18N.getLocale()).toBe("en");
    I18N.setLocale("zh-TW");
    expect(I18N.htmlLang()).toBe("zh-Hant");
    I18N.setLocale("zh-CN");
    expect(I18N.htmlLang()).toBe("zh-Hans");
    I18N.setLocale("ko");
    expect(I18N.htmlLang()).toBe("ko");
  });

  test("no translation value is the raw key name", () => {
    for (const locale of I18N.locales) {
      I18N.setLocale(locale);
      const raw = KO_KEYS.filter((key) => I18N.t(key) === key);
      expect(raw).toEqual([]);
    }
  });

  test("every data-i18n key and t() call in the Studio resolves", () => {
    const html = renderDashboardHtml("0000");
    const app = getDashboardJs();
    const attrKeys = [...html.matchAll(/data-i18n(?:-html|-title|-aria-label|-placeholder)?="([^"]+)"/g)].map((m) => m[1] ?? "");
    const callKeys = [...app.matchAll(/\bt\(\s*"([^"]+)"/g)].map((m) => m[1] ?? "");
    expect([...attrKeys, ...callKeys].filter((key) => !(key in KO_DICT))).toEqual([]);
  });

  test("dynamic keys built at runtime exist", () => {
    const platformKeys = ["darwin", "win32", "linux"];
    const dynamic = [
      ...platformKeys.map((p) => `platform.pick.${p}`),
      ...platformKeys.map((p) => `platform.keepAwake.${p}`),
      ...["write_file", "edit_file", "undo_file", "trash_file", "move_file", "fetch_chat_images"].map((tool) => `receipts.tool.${tool}`),
    ];
    for (const key of dynamic) expect([key, key in KO_DICT]).toEqual([key, true]);
  });

  test("translations never contain empty or escaped placeholders", () => {
    for (const locale of I18N.locales) {
      for (const key of KO_KEYS) {
        const value = entry(locale, key);
        // Some values intentionally keep a leading/trailing space because the UI appends them inline.
        // Empty template literals like `{}` or doubled braces are never intended.
        expect([key, /[{}]\s*[{}]/.test(value)]).toEqual([key, false]);
        expect([key, value.includes("\\{")]).toEqual([key, false]);
      }
    }
  });

  test("Korean source values are never stripped by stripPlaceholders", () => {
    // Guards against a key whose whole value is placeholders, which would render blank.
    for (const key of KO_KEYS) {
      expect([key, stripPlaceholders(entry("ko", key)).trim().length > 0]).toEqual([key, true]);
    }
  });

  test("Studio HTML renders topbar Star button and dismissible Star prompt", () => {
    const html = renderDashboardHtml("0000");
    expect(html).toContain('id="topbarStarLink"');
    expect(html).toContain('id="starPromptPopup"');
    expect(html).toContain("https://github.com/remorser58/gemination");
    for (const locale of I18N.locales) {
      I18N.setLocale(locale);
      expect(I18N.t("starPopup.cta").length).toBeGreaterThan(0);
    }
  });
});
