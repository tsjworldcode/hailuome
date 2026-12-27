/** @jsxImportSource preact */
import type { VNode } from 'preact';
import { signal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import { t } from '../lib/i18n';
import { SettingsSectionHeader } from './settings/SettingsSectionHeader';

const version = signal<string>('');
const appVersion = signal<string>('');
const loaded = signal<boolean>(false);

export function AppVersion(): VNode | null {
  useEffect(() => {
    if (loaded.value) return;
    loaded.value = true;
    void (async () => {
      try {
        const res = await fetch('/site-version.json', { cache: 'no-store' });
        const parsed = (await res.json()) as { version?: unknown; app_version?: unknown };
        if (typeof parsed.version === 'string' && parsed.version.trim()) {
          version.value = parsed.version.trim();
        }
        if (typeof parsed.app_version === 'string' && parsed.app_version.trim()) {
          appVersion.value = parsed.app_version.trim();
        }
      } catch {
        version.value = '';
        appVersion.value = '';
      }
    })();
  }, []);

  if (!version.value && !appVersion.value) return null;
  // 设置页展示：应用 SemVer（来自 package.json 构建注入）+ 部署构建号
  const primary = appVersion.value ? `v${appVersion.value}` : `v${version.value}`;
  const label = appVersion.value && version.value ? `${primary} · ${version.value}` : primary;

  return (
    <>
      <SettingsSectionHeader sectionKey="appVersion" title={t('appVersionAria')} />
      <p class="text-center text-[11px] leading-5 text-slate-400 dark:text-zinc-500" aria-label={t('appVersionAria')}>
        {label}
      </p>
    </>
  );
}
