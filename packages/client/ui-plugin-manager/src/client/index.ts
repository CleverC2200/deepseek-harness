import type {} from '@deepseek-ai/dsh-client-product-analytics/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { SlotMap as ClientSlotMap } from '@deepseek-ai/dsh-client-ui-slots'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
// Type-only: the ctx.remote Context merge and the forwarded-event key face.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: the forwarded events' own declaration (`$on`'s key face resolves
// through the owning package's client-safe types subpath).
import type {} from '@deepseek-ai/dsh-plugin-manager/types'
import { PluginManagerPage, type ExtensionNavigationFace, type PluginManagerChildSlot } from './PluginManagerPage.tsx'
import { PluginRefreshToast, type PluginRefreshToastFace } from './PluginRefreshToast.tsx'
import { configLedgerSource, extensionSettingsSource } from './config-ledger.ts'
import { PluginManagerController, type PluginManagerFace } from './manager-store.ts'
import { en, zh, type PluginManagerLocaleKey } from './locales.ts'
import { createNavigationStore } from './navigation-store.ts'
import { AutomationIcon, AutomationSetupPanel, PluginManagerEntry, PluginsIcon } from './sidebar-panels.tsx'
import type {} from './slot-contract.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Cross-plugin navigation to the Plugins panel. */
    pluginNavigation: {
      /**
       * Open a bundle's details without changing the current Session.
       * An absent bundle displays the plugin list after loading.
       * @param packageName - npm package name of the bundle.
       */
      openBundle(packageName: string): void
    }
  }
}

export type { PluginManagerPageProps } from './PluginManagerPage.tsx'
export type { ConfigLedger, OfficialItem } from './config-ledger.ts'
export type { PluginManagerFace } from './manager-store.ts'
export type { PluginManagerLocaleKey } from './locales.ts'
export type {
  ConfigPageForm, PluginActivationOwnerProps, PluginConfigViewProps, PluginDetailProps, PluginPackageRef, PluginRowRef, PluginsSubject,
} from './slot-contract.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Plugin manager tab copy. */
    'pluginManager': PluginManagerLocaleKey
  }
  interface SlotFactoryMap {
    'plugin-manager.page': {
      scope: 'root'
      props: { presentation: 'main' | 'settings' }
      children: { [Key in PluginManagerChildSlot]: Pick<ClientSlotMap[Key], 'kind' | 'scope'> }
      store: ReturnType<typeof createNavigationStore>
      inject: PluginManagerFace & ExtensionNavigationFace
      locale: 'pluginManager'
    }
  }
}

/** Dictionary namespace owned by this plugin. */
export const NS = 'pluginManager'

const SETTINGS_ID = 'plugin-manager'
const PLUGINS_PANEL = 'plugins' as MainPanelId
const SCHEDULES_PANEL = 'schedules' as MainPanelId
const SCHEDULE_BUNDLE = '@deepseek-ai/dsh-experimental-schedule-bundle'

export const inject = ['slots', 'locale', 'remote', 'remote.pluginManager', 'remote.pluginInventory', 'remote.pluginRegistryProbe', 'configForms', 'settingsNavigation', 'layout']

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-plugin-manager: dictionaries')
  const t = ctx.locale.bind(NS)
  const controller = new PluginManagerController(ctx)
  ctx.effect(() => () => { controller.dispose() }, 'ui-plugin-manager: controller')
  // The Host says when what is installed, enabled, or composed changed — from
  // this page, the CLI, or another browser — and streams install output.
  ctx.effect(() => {
    // A page never rendered holds no snapshot to refresh.
    const refresh = (): void => {
      if (controller.getSnapshot().status !== 'idle') void controller.load()
    }
    const disposers = [
      ctx.remote.$on('plugin-manager/changed', refresh),
      ctx.remote.$on('plugin-manager/install-log', (chunk) => { controller.appendLog(chunk) }),
      ctx.remote.$on('plugin-manager/install-state', (progress) => { controller.installProgress(progress) }),
      ctx.on('connection/reset', refresh),
    ]
    return () => { for (const dispose of disposers) dispose() }
  }, 'ui-plugin-manager: host invalidations')

  const configLedger = configLedgerSource(ctx)
  const extensionSettings = extensionSettingsSource(ctx)
  const face = controller.inject(configLedger, text => ctx.locale.resolveText(text))
  const settingsVisible = createSnapshotStore(false)
  const navigation = createNavigationStore()
  const instance = navigation.create()
  ctx.slots.registerFactory({
    name: 'plugin-manager.page',
    scope: 'root',
    locale: NS,
    children: {
      'plugins.item': { kind: 'list', scope: 'root' },
      'plugins.bundle.activation': { kind: 'keyed', scope: 'root' },
      'plugins.bundle.config': { kind: 'keyed', scope: 'root' },
      'plugins.row.config': { kind: 'keyed', scope: 'root' },
      'plugins.detail.actions': { kind: 'list', scope: 'root' },
      'plugins.detail.badge': { kind: 'list', scope: 'root' },
      'plugins.detail.section': { kind: 'list', scope: 'root' },
      'plugins.list.badge': { kind: 'list', scope: 'root' },
      'plugins.list.actions': { kind: 'list', scope: 'root' },
      'plugins.list.tools': { kind: 'list', scope: 'root' },
    },
    store: { ...navigation, create: () => instance },
    inject: () => ({
      ...face,
      hooks: { ...face.hooks, extensionSettings },
      openExtensionSettings: (id: string) => ctx.settingsNavigation.open(id),
    }),
  }, PluginManagerPage)
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'plugin-manager.refresh-toast', locale: NS,
    inject: (): PluginRefreshToastFace => ({
      hooks: { pluginManager: face.hooks.pluginManager },
      dismissNotice: face.dismissNotice,
    }),
  }, PluginRefreshToast))
  ctx.slots.inject('settings.section', function* () {
    yield ctx.slots.register({
      name: 'settings.section',
      id: SETTINGS_ID,
      order: Number.MAX_SAFE_INTEGER,
      label: () => t('settingsPanel'),
      inject: () => ({
        presentation: 'settings' as const, hooks: { settingsVisible }, setSettingsVisible: settingsVisible.set,
      }),
    }, PluginManagerEntry)
    const disposeNavigation = ctx.reflect.provide('pluginNavigation', {
      openBundle: (packageName: string) => {
        ctx.settingsNavigation.open(SETTINGS_ID)
        instance.actions.setView({ kind: 'package', name: packageName })
      },
    })
    yield () => { void disposeNavigation() }
  })
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PLUGINS_PANEL,
    inject: () => ({
      presentation: 'main' as const, hooks: { settingsVisible }, setSettingsVisible: settingsVisible.set,
    }),
  }, PluginManagerEntry))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: PLUGINS_PANEL, order: 0, label: () => t('panel'), locale: NS,
  }, PluginsIcon))
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: SCHEDULES_PANEL,
    priority: 100,
    locale: NS,
    inject: () => ({
      openSchedulePlugin: () => {
        instance.actions.setView({ kind: 'package', name: SCHEDULE_BUNDLE })
        ctx.layout.selectPanel(PLUGINS_PANEL)
      },
    }),
  }, AutomationSetupPanel))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: SCHEDULES_PANEL, priority: 100, order: 10, label: () => t('automation'), locale: NS,
  }, AutomationIcon))
}
