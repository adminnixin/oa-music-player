import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import en from "./locales/en";
import zh from "./locales/zh";
import ru from "./locales/ru";
import es from "./locales/es";
import fr from "./locales/fr";
import de from "./locales/de";
import { backendErrors } from "./backendErrors";

export const LANGUAGES = [
  { code: "en", native: "English" },
  { code: "zh", native: "简体中文" },
  { code: "ru", native: "Русский" },
  { code: "es", native: "Español" },
  { code: "fr", native: "Français" },
  { code: "de", native: "Deutsch" },
] as const;

export type LangCode = (typeof LANGUAGES)[number]["code"];

const KEY = "oa.lang";

function initialLanguage(): LangCode {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved && LANGUAGES.some((l) => l.code === saved)) return saved as LangCode;
  } catch {
    /* storage unavailable */
  }
  const sys = (navigator.language || "en").slice(0, 2).toLowerCase();
  return (LANGUAGES.find((l) => l.code === sys)?.code ?? "en") as LangCode;
}

i18n.use(initReactI18next).init({
  resources: {
    en: { translation: { ...en, backendErrors: backendErrors.en } },
    zh: { translation: { ...zh, backendErrors: backendErrors.zh } },
    // Russian plural rules also ask for _few/_many; the ru strings use a count-neutral form.
    ru: {
      translation: {
        ...ru,
        backendErrors: backendErrors.ru,
        drawer: { ...ru.drawer, trackCount_few: ru.drawer.trackCount_other, trackCount_many: ru.drawer.trackCount_other },
      },
    },
    es: { translation: { ...es, backendErrors: backendErrors.es } },
    fr: { translation: { ...fr, backendErrors: backendErrors.fr } },
    de: { translation: { ...de, backendErrors: backendErrors.de } },
  },
  lng: initialLanguage(),
  fallbackLng: "en",
  interpolation: { escapeValue: false }, // React already escapes
  returnNull: false,
});

const syncHtmlLang = (lng: string) => {
  document.documentElement.lang = lng === "zh" ? "zh-CN" : lng;
};
syncHtmlLang(i18n.language);

/** Switch language live (every `useTranslation` consumer re-renders) and persist it. */
export function setLanguage(code: LangCode) {
  i18n.changeLanguage(code);
  syncHtmlLang(code);
  try {
    localStorage.setItem(KEY, code);
  } catch {
    /* storage unavailable: choice lasts for this session */
  }
}

// Detached panel windows share localStorage: follow language changes made in the main window.
window.addEventListener("storage", (e) => {
  if (e.key === KEY && e.newValue && e.newValue !== i18n.language) {
    i18n.changeLanguage(e.newValue);
    syncHtmlLang(e.newValue);
  }
});

export default i18n;
