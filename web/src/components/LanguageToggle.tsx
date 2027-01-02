/** @jsxImportSource preact */
import type { VNode } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import {
  initLanguage,
  language,
  LANGUAGE_CODES,
  LANGUAGE_STORAGE_KEY,
  normalizeLanguage,
  setLanguage,
  SUPPORTED_LOCALES,
  t,
  type Language,
} from '../lib/i18n';
import { SettingsSectionHeader } from './settings/SettingsSectionHeader';

function useLanguageSync(): void {
  useEffect(() => {
    initLanguage();

    function onStorage(e: StorageEvent): void {
      if (e.key !== LANGUAGE_STORAGE_KEY) return;
      void setLanguage(normalizeLanguage(e.newValue));
    }
    function onPageLoad(): void {
      initLanguage();
    }
    window.addEventListener('storage', onStorage);
    document.addEventListener('astro:page-load', onPageLoad);
    return () => {
      window.removeEventListener('storage', onStorage);
      document.removeEventListener('astro:page-load', onPageLoad);
    };
  }, []);
}

function LanguageButtons({ compact = false }: { readonly compact?: boolean }): VNode {
  // UX-I18N-SYNC：水合完成前不画「选中」态，避免 SSG 默认 zh 高亮与 localStorage=en 打架
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => {
    initLanguage();
    setHydrated(true);
  }, []);

  return (
    <div
      role="radiogroup"
      aria-label={compact ? t('languageCompactLabel') : t('languageGroup')}
      class={
        compact
          ? 'inline-flex items-center gap-0.5 rounded-full border border-zinc-200/80 bg-zinc-100/70 p-0.5 transition-colors dark:border-zinc-800 dark:bg-zinc-900/70'
          : 'mt-3 inline-flex flex-wrap gap-1 rounded-full border border-zinc-200/80 bg-zinc-100/70 p-1 transition-colors dark:border-zinc-800 dark:bg-zinc-900/70'
      }
    >
      {LANGUAGE_CODES.map((code: Language) => {
        const meta = SUPPORTED_LOCALES[code];
        const active = hydrated && language.value === code;
        return (
          <button
            key={code}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => void setLanguage(code)}
            class={
              compact
                ? 'min-w-[36px] rounded-full px-3 py-1.5 text-xs font-semibold transition-colors ' +
                  (active
                    ? 'bg-white text-sky-700 shadow-sm shadow-zinc-900/5 ring-1 ring-black/[0.04] dark:bg-zinc-800 dark:text-sky-300 dark:ring-white/10'
                    : 'text-zinc-600 hover:text-zinc-950 dark:text-zinc-400 dark:hover:text-zinc-100')
                : 'inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-sm font-medium transition-colors ' +
                  (active
                    ? 'bg-white text-sky-700 shadow-sm shadow-zinc-900/5 ring-1 ring-black/[0.04] dark:bg-zinc-800 dark:text-sky-300 dark:ring-white/10'
                    : 'text-zinc-600 hover:text-zinc-950 dark:text-zinc-400 dark:hover:text-zinc-100')
            }
          >
            {compact ? meta.shortName : meta.nativeName}
          </button>
        );
      })}
    </div>
  );
}

export function CompactLanguageToggle(): VNode {
  useLanguageSync();
  return <LanguageButtons compact />;
}

export function LanguageToggle(): VNode {
  useLanguageSync();

  return (
    <section
      class="rounded-lg border border-slate-200 bg-white p-5 shadow-sm dark:border-zinc-800 dark:bg-zinc-900"
      aria-labelledby="language-toggle-heading"
    >
      <SettingsSectionHeader sectionKey="language" title={t('languageTitle')} />
      <p class="mt-1 text-xs leading-5 text-slate-600 dark:text-zinc-400">
        {t('languageDescription')}
      </p>
      <LanguageButtons />
    </section>
  );
}
