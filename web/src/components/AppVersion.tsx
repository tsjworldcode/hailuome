/** @jsxImportSource preact */
import type { VNode } from 'preact';
import { signal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import { t } from '../lib/i18n';
import { SettingsSectionHeader } from './settings/SettingsSectionHeader';

const version = signal<string>('');
const appVersion = signal<string>('');
const loaded = signal<boolean>(false);

function useLoadAppVersion(): void {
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
}

function readVersionLabel(): string {
  // 优先显示应用 SemVer（来自 package.json 构建注入），并附部署构建号
  if (appVersion.value && version.value) return `v${appVersion.value} · ${version.value}`;
  if (appVersion.value) return `v${appVersion.value}`;
  if (version.value) return `v${version.value}`;
  return '';
}

/** 设置页顶部直显的小号版本标记（避免版本号只藏在折叠的「高级」分组里）。 */
export function AppVersionBadge(props: { readonly class?: string }): VNode | null {
  useLoadAppVersion();
  const label = readVersionLabel();
  if (!label) return null;
  return (
    <span class={props.class} aria-label={t('appVersionAria')} data-testid="settings-app-version">
      {label}
    </span>
  );
}

export function AppVersion(): VNode | null {
  useLoadAppVersion();
  const label = readVersionLabel();
  if (!label) return null;

  return (
    <>
      <SettingsSectionHeader sectionKey="appVersion" title={t('appVersionAria')} />
      <p class="text-center text-[11px] leading-5 text-slate-400 dark:text-zinc-500" aria-label={t('appVersionAria')}>
        {label}
      </p>
    </>
  );
}
