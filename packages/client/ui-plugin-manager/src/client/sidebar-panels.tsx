import { useLayoutEffect } from 'react'
import { Button, IconClockOutlineRegular, IconPluginPinwheelOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale, PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import css from './PluginManagerPage.module.css'

type PluginManagerEntryProps = PropsRenderFactories & InjectFace<{
  presentation: 'main' | 'settings'
  hooks: { settingsVisible: HostObservable<boolean> }
  setSettingsVisible: (visible: boolean) => void
}>

export function PluginManagerEntry({ presentation, renderFactorySlot, useSettingsVisible, setSettingsVisible }: PluginManagerEntryProps) {
  const settings = presentation === 'settings'
  const settingsActive = useSettingsVisible(visible => visible)
  useLayoutEffect(() => {
    if (!settings) return
    setSettingsVisible(true)
    return () => { setSettingsVisible(false) }
  }, [settings, setSettingsVisible])
  return settings || !settingsActive ? renderFactorySlot('plugin-manager.page', { presentation }) : null
}

export function PluginsIcon({ size }: PropsRuntime<'sidebar.panellist'>) {
  return <IconPluginPinwheelOutlineRegular size={size} />
}

export function AutomationIcon({ size }: PropsRuntime<'sidebar.panellist'>) {
  return <IconClockOutlineRegular size={size} />
}

export function AutomationSetupPanel({ t, openSchedulePlugin }: PropsLocale<'pluginManager'> & { openSchedulePlugin: () => void }) {
  return (
    <section className={css.page}>
      <header className={css.pageHead} data-window-drag>
        <h1 className={css.pageTitle}>{t('automation')}</h1>
      </header>
      <div className={css.group}>
        <p className={css.status}>{t('automationSetup')}</p>
        <div><Button onClick={openSchedulePlugin}>{t('automationPlugin')}</Button></div>
      </div>
    </section>
  )
}
