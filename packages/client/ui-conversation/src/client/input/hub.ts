import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
/**
 * Session-bound input registry and default-send routing for Conversation.
 * Each retained Session binding owns one shell, its input listeners, and its
 * catalog subscription. Saved drafts enter the model before the first lookup
 * returns; Session-scope disposal releases the shell and its resources.
 */
import type {} from '@deepseek-ai/dsh-client-product-analytics/client'
import type { PlanProjection } from '@deepseek-ai/dsh-plan-mode/types'
import type { GoalProjection } from '@deepseek-ai/dsh-goal/types'
import type { Context } from '@deepseek-ai/cordis'
import type {
  ISessions, SessionBinding, SessionFace, SessionReference, SessionSnapshot,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import type { ModelSelectionProjection } from '@deepseek-ai/dsh-agent/types'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type {
  DraftAttachmentId, DraftAttachmentSerializationResult, DraftInitializationOptions, DraftInitializationResult, InputState,
  InputTriggerController, SessionInputResolver, SessionInput, SubmitOutcome,
} from '../contract/input.ts'
import type { ComposerKeyboard } from '../contract/draft-editor.ts'
import type { ComposerBlocks } from '../contract/composer-blocks.ts'
import type { InputSubmitMode } from '../contract/composer-submission.ts'
import type { CommandPopup } from '@deepseek-ai/dsh-client-commands/client'
import { SessionInputShell } from './facade.ts'
import { reportMessageSubmission } from './submission-analytics.ts'
import { draftKey, readScoped, saveScoped, scopedDrafts } from '../scoped-draft.ts'
import { inspectConversationDraft, readConversationDraft } from '../stores.ts'

/** Attachment-send face resolved lazily to keep hub/service construction acyclic. */
interface ConversationAttachmentFace {
  readonly blocks: ComposerBlocks
  sendSession(
    session: SessionFace,
    text: string,
    attachmentIds: readonly DraftAttachmentId[],
    mode: InputSubmitMode,
    signal?: AbortSignal,
    accept?: () => void,
  ): Promise<SubmitOutcome>
  serializeDraftAttachments(attachmentIds: readonly DraftAttachmentId[]): Promise<DraftAttachmentSerializationResult>
  releaseDraftAttachment(id: DraftAttachmentId): void
}

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    /** A Session whose composer draft holds attachments, kept without its event connection. */
    draft: unknown
  }
}

/** Whether a draft must keep its Session: it holds browser-owned attachments that nothing can restore. */
function draftNeedsHold(input: InputState, session: SessionSnapshot): boolean {
  return input.attachmentIds.length > 0 && !session.removed
}

/** Per-Session marker that a page unload discarded the draft's browser-owned attachments. */
const UNLOAD_MARK_PREFIX = 'dsh.composer-draft-attachments-unloaded'

/** Record that an unloading page held draft attachments for these Sessions. */
function writeUnloadMarks(sessionIds: readonly SessionId[]): void {
  try {
    for (const sessionId of sessionIds) localStorage.setItem(`${UNLOAD_MARK_PREFIX}.${sessionId}`, '1')
  } catch (error) {
    console.error('conversation draft attachment unload marks could not be saved; a reload cannot report the loss', error)
  }
}

/** Remove one Session's unload marker. @returns whether the marker was present. */
function takeUnloadMark(sessionId: SessionId): boolean {
  try {
    const key = `${UNLOAD_MARK_PREFIX}.${sessionId}`
    const marked = localStorage.getItem(key) !== null
    localStorage.removeItem(key)
    return marked
  } catch (error) {
    console.error('conversation draft attachment unload mark could not be read', error)
    return false
  }
}

/** Session-addressed input facade registry (SessionInputResolver face + composer-layer extras). */
export class InputHub implements SessionInputResolver {
  private readonly activeOwners = new WeakMap<SessionInputShell, { key: string | null; failed: boolean }>()

  private saved(id: SessionId) {
    return scopedDrafts() ? readScoped(draftKey(this.rootCtx, id)) : inspectConversationDraft(id)
  }

  private readonly residentDrafts = new Map<SessionBinding, SessionInputShell>()
  private readonly shells = new WeakMap<SessionBinding, SessionInputShell>()

  /**
   * @param ctx - client root context (services resolved lazily per call — boot order stays free).
   * @param t - conversation-namespace translate thunk (reads the active locale at call time).
   */
  constructor(
    private readonly rootCtx: Context,
    private readonly t: TranslateNS<'conversation'>,
    private readonly revealSession?: (id: SessionId) => void,
  ) {
    // An unloading page discards the attachments of every draft that holds its Session.
    rootCtx.effect(() => {
      const canonical = (_key: string, value: unknown): unknown => value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value
      const canRestoreLocalFiles = (draft: import('../contract/draft-editor.ts').DraftSnapshot): boolean => {
        let end = 0
        for (const ref of draft.references) {
          if (ref.source !== 'reference' || ref.appearance !== 'file' || ref.invalid
            || ref.ref !== ref.clipboardText || !/^@[A-Za-z]:[\\/]/u.test(ref.ref)
            || ref.offset < end || ref.length !== ref.ref.length
            || draft.text.slice(ref.offset, ref.offset + ref.length) !== ref.ref) return false
          const parts = ref.ref.slice(4).split(/[\\/]/u)
          if (parts.at(-1) !== ref.label || parts.some(part =>
            !part || part === '.' || part === '..' || /[\u0000-\u001f:*?"<>|]|[. ]$/u.test(part))) return false
          end = ref.offset + ref.length
        }
        return true
      }
      const prepareClose = (e: Event): void => {
        const result = (e as CustomEvent<{ blocked?: string; target?: string; reveal?: () => boolean; drafts: number; refresh?: () => Promise<boolean> }>).detail
        const block = (id: SessionId, attachments?: readonly string[]): void => {
          e.preventDefault()
          const list = this.rootCtx?.get('workspaces')?.list.getSnapshot()
          if (!list || list.phase !== 'ready' || list.archivedSessionIds.includes(id)) return
          const members = list.items.filter(item => item.sessionIds.includes(id))
          if (members.length !== 1) return
          const title = members[0]?.title
          if (title) result.blocked = title.slice(0, 64) + ' · ' + id.slice(-8)
          const owner = members[0]?.workspaceId
          const reveal = this.revealSession
          if (!owner || !title || !reveal || !attachments?.length) return
          const binding = this.sessions().binding(id)
          if (!binding || binding.session.getSnapshot().removed) return
          const rows = this.sessions().list.getSnapshot()
          if (rows.phase !== 'ready' || !rows.ids.includes(id)) return
          result.target = JSON.stringify([performance.timeOrigin, owner, id, attachments])
          result.reveal = () => { reveal(id); return true }
        }
        try {
          const held = new Set(this.draftHeldSessions())
          for (const [binding, shell] of this.residentDrafts) {
            const session = binding.session.getSnapshot()
            const input = shell.snapshot
            held.delete(binding.sessionId)
            if (input.attachmentIds.length || input.phase !== 'plain' || session.pendingSubmissions.length) return block(binding.sessionId, input.attachmentIds)
            const snapshot = shell.draftSnapshot
            const hasDraft = snapshot.text !== '' || snapshot.references.length > 0 || snapshot.command !== undefined || !!snapshot.quotes?.length
            let restorable = session.openState === 'open'
            if (hasDraft && session.blank) {
              const detail: { id: SessionId; confirmed: boolean; background: boolean; refresh?: () => Promise<boolean> } = { id: binding.sessionId, confirmed: false, background: false }
              window.dispatchEvent(new CustomEvent('gea-check-resume', { detail }))
              if (!detail.confirmed) {
                if (detail.refresh) result.refresh = detail.refresh
                return block(binding.sessionId)
              }
              if (detail.background && session.openState === 'cold' && canRestoreLocalFiles(snapshot)
                && snapshot.command === undefined && !snapshot.quotes?.length) restorable = true
            }
            if (hasDraft && (session.removed || !restorable || this.sessions().binding(binding.sessionId) !== binding)) {
              block(binding.sessionId)
              return
            }
            shell.persistCurrentDraft()
            const owner = this.activeOwners.get(shell)
            if (owner && (owner.failed || shell.parkedFiles || owner.key !== draftKey(this.rootCtx, binding.sessionId))) return block(binding.sessionId)
            if (owner && !owner.key && !hasDraft) continue
            if (JSON.stringify(this.saved(binding.sessionId), canonical) !== JSON.stringify(snapshot, canonical)) return block(binding.sessionId)
          }
          if (held.size > 0) return e.preventDefault()
          result.drafts++
        } catch {
          e.preventDefault()
        }
      }
      window.addEventListener('gea-prepare-close', prepareClose)
      const onHide = (): void => { writeUnloadMarks([...this.residentDrafts].filter(([, shell]) => shell.snapshot.attachmentIds.length > 0).map(([binding]) => binding.sessionId)) }
      // A back-forward cache restore keeps the drafts, so the marks just written are stale.
      const onShow = (event: PageTransitionEvent): void => {
        if (!event.persisted) return
        for (const sessionId of this.draftHeldSessions()) takeUnloadMark(sessionId)
      }
      window.addEventListener('pagehide', onHide)
      window.addEventListener('pageshow', onShow)
      return () => {
        window.removeEventListener('gea-prepare-close', prepareClose)
        window.removeEventListener('pagehide', onHide)
        window.removeEventListener('pageshow', onShow)
      }
    }, 'conversation.input: draft attachment unload marks')
  }

  /**
   * Resolve the facade for one session-scope ctx (SessionInputResolver face).
   * @param actx - session-scope context.
   * @returns the resident per-session facade.
   */
  for(actx: Context): SessionInput {
    const sessions = this.sessions()
    const session = sessions.sessionOf(actx)
    const binding = session === undefined ? undefined : sessions.binding(session.sessionId)
    if (binding === undefined || binding.session !== session) {
      throw new Error('conversation.input.for requires a retained Session scope')
    }
    return this.shellFor(binding)
  }

  blankDraftState(id: SessionId): 'empty' | 'draft' | 'unknown' {
    const binding = this.sessions().binding(id)
    const shell = binding && this.residentDrafts.get(binding)
    if (shell && (shell.snapshot.attachmentIds.length || shell.snapshot.phase !== 'plain' || binding?.session.getSnapshot().pendingSubmissions.length)) return 'unknown'
    const saved = this.saved(id)
    if (!saved) return 'unknown'
    const occupied = (draft: typeof saved) => draft.text !== '' || draft.references.length > 0 || draft.command !== undefined || !!draft.quotes?.length
    if (shell && occupied(shell.draftSnapshot) !== occupied(saved)) return 'unknown'
    return occupied(saved) ? 'draft' : 'empty'
  }

  requestDraftInitialization(binding: SessionBinding, options: DraftInitializationOptions): DraftInitializationResult {
    if (this.sessions().binding(binding.sessionId) !== binding) {
      throw new Error('conversation.input.requestDraftInitialization requires a retained Session binding')
    }
    return this.shellFor(binding).requestDraftInitialization(options)
  }

  /**
   * Resolve the resident shell for an already-retained, addressable Session binding.
   * Draft import completes before return. The Session scope owns input listeners,
   * the inject-managed catalog subscription, and shell teardown.
   * @param binding - session assembly handle.
   * @returns the shell.
   */
  shellFor(binding: SessionBinding): SessionInputShell {
    const existing = this.shells.get(binding)
    if (existing !== undefined) return existing
    const { session, ctx: actx } = binding
    const shell = new SessionInputShell({
      actx,
      submissionState: () => {
        const state = session.getSnapshot()
        const model = session.projections.faceOf('modelSelection').getSnapshot() as ModelSelectionProjection | undefined
        const plan = session.projections.faceOf('plan').getSnapshot() as PlanProjection | undefined
        const goal = session.projections.faceOf('goal').getSnapshot() as GoalProjection | null | undefined
        const agentPreset = session.projections.faceOf('agentPreset').getSnapshot()
        const selection = model?.next ?? model?.lastUsed
        return Object.freeze({
          ...state.blank ? {} : { sessionId: state.sessionId },
          ...selection == null ? {} : { model: Object.freeze({
            provider: selection.provider, name: selection.model,
            ...selection.reasoningEffort === undefined ? {} : { effort: selection.reasoningEffort },
          }) },
          runMode: plan?.active ? 'plan' : goal?.goal.phase === 'active' ? 'goal' : 'default',
          running: state.running,
          newSession: state.blank,
          ...typeof agentPreset === 'string' ? { agentPreset } : {},
        })
      },
      messageSubmitted: (submission) => { reportMessageSubmission(this.rootCtx, submission) },
      inputTriggers: () => this.controller(actx),
      popup: () => this.popup(actx),
      inbox: session.projections.faceOf('inbox') as ObservableSnapshot<InboxState | undefined>,
      events: binding.eventSource,
      defaultSink: (text, attachmentIds, mode, signal, accept) => this.sink(session, text, attachmentIds, mode, signal, accept),
      quoteRemoveLabel: () => this.t('quote.remove'),
      session: () => session.getSnapshot(),
      composerBlock: () => this.conversation().blocks.storeFor(session.sessionId).getSnapshot(),
      steerQueue: () => { void this.steerQueue(session, shell) },
      commandAttachments: {
        serialize: async (ids) => {
          const result = await this.conversation().serializeDraftAttachments(ids)
          return result.attachments
        },
        // Asymmetric with serialize on purpose: release settles AFTER the
        // submit RPC, where session teardown may already have unloaded the
        // conversation service (the same tolerance as the scope disposer
        // above); leaked preview URLs then die with the document.
        release: (ids) => {
          const conversation = this.rootCtx.get('conversation') as ConversationAttachmentFace | undefined
          for (const attachmentId of ids) conversation?.releaseDraftAttachment(attachmentId)
        },
        unsupportedNotice: token => this.t('command.attachmentsUnsupported', {
          command: token.trim().replace(/^\//u, ''),
        }),
      },
    })
    this.shells.set(binding, shell)
    this.residentDrafts.set(binding, shell)
    // The one teardown axis: listeners, shell, and map entries all ride the
    // scope fiber (nothing here outlives the scope).
    actx.effect(() => {
      const offs = [
        actx.on('slash/input-begin-command', req =>
          shell.beginCommand(req.claim, req.span) ? true : undefined),
        actx.on('slash/input-insert-reference', req =>
          shell.insertReference(req.reference, req.span) ? true : undefined),
        actx.on('slash/input-consume-token', req =>
          shell.consumeToken(req.guard) ? true : undefined),
        actx.on('slash/input-insert-text', req =>
          shell.insertText(req.text, req.span, req.continue === true) ? true : undefined),
      ]
      return () => {
        for (const off of offs) off()
        const drafts = shell.dispose()
        this.residentDrafts.delete(binding)
        this.shells.delete(binding)
        // The draft hold keeps this scope while the draft has attachments, so teardown releases them for good.
        const conversation = this.rootCtx.get('conversation') as ConversationAttachmentFace | undefined
        for (const attachmentId of drafts) conversation?.releaseDraftAttachment(attachmentId)
      }
    }, 'conversation.input: session shell')
    actx.effect(() => this.holdDraft(binding, shell), 'conversation.input: draft hold')
    actx.inject(['inputTriggers'], (scope) => {
      scope.effect(() => {
        shell.refreshLexiconSubscription()
        return () => { shell.refreshLexiconSubscription() }
      }, 'conversation.input: reference catalogs')
    })
    if (scopedDrafts()) {
      const current = () => draftKey(this.rootCtx, binding.sessionId)
      const owner = { key: null as string | null, failed: false }
      this.activeOwners.set(shell, owner)
      const unsaved = new Map<string, typeof shell.draftSnapshot>()
      let invalid = false
      let rotating = false
      const sync = (key: string | null): void => {
        if (rotating || (owner.key === key && key !== null)) return
        rotating = true
        const previous = owner.key
        owner.key = key
        try {
          const draft = key ? unsaved.get(key) ?? readScoped(key) : undefined
          invalid = !!key && !draft
          owner.failed = unsaved.size > 0 || invalid
          shell.changeDraftOwner(previous, key, draft ?? { text: '', references: [] }, () =>
            owner.key !== null && owner.key === current() && !owner.failed)
        } finally { rotating = false }
      }
      shell.bindDraftPersistence(draft => {
        if (rotating || !owner.key || invalid) return
        const key = owner.key
        if (key !== current() || !saveScoped(key, draft)) unsaved.set(key, draft)
        else unsaved.delete(key)
        owner.failed = unsaved.size > 0
      })
      sync(null)
      actx.inject(['conversationDraftOwners'], scope => {
        const service = scope.conversationDraftOwners
        scope.effect(() => {
          const refresh = () => sync(service.key(binding.sessionId))
          const off = service.subscribe(refresh)
          refresh()
          return () => { off(); sync(null) }
        })
      })
    } else shell.setDraft(readConversationDraft(binding.sessionId))
    // A reload discarded the browser-owned attachments; say so instead of dropping them silently.
    if (takeUnloadMark(binding.sessionId)) shell.notify('error', this.t('attachments.unavailable'))
    return shell
  }

  /**
   * Hold the Session without its event connection while its draft has attachments, so leaving the recent views
   * keeps the scope, and with it the shell and its attachments.
   * @returns disposer releasing the hold.
   */
  private holdDraft(binding: SessionBinding, shell: SessionInputShell): () => void {
    const sessions = this.sessions()
    let reference: SessionReference | undefined
    const release = (): void => {
      const held = reference
      reference = undefined
      held?.release()
    }
    const sync = (): void => {
      const state = binding.session.getSnapshot()
      const needed = shell.parkedFiles || this.activeOwners.get(shell)?.failed === true || draftNeedsHold(shell.snapshot, state) || (!state.removed && state.blank && shell.snapshot.draft !== '')
      if (needed === (reference !== undefined)) return
      if (!needed) {
        release()
        return
      }
      const target = sessions.subagentAddress(binding.sessionId) ?? binding.sessionId
      reference = sessions.retain(target, { source: 'draft', connection: false })
    }
    const stops = [shell.state.subscribe(sync), binding.session.subscribe(sync)]
    sync()
    return () => {
      for (const stop of stops) stop()
      release()
    }
  }

  /** Sessions a draft reference currently holds. */
  private draftHeldSessions(): SessionId[] {
    const sessions = this.sessions()
    // byId also lists retained subagent Sessions outside the Host list.
    return (Object.keys(sessions.list.getSnapshot().byId) as SessionId[])
      .filter(id => (sessions.retainInfo(id).getSnapshot().retainedBy.draft ?? 0) > 0)
  }

  /**
   * Resident shell by session id (service-face path; the provide channel has
   * normally created it already — this covers direct id-addressed access).
   * @param id - session id.
   * @returns the shell.
   */
  shell(id: SessionId): SessionInputShell {
    const binding = this.sessions().binding(id)
    if (binding === undefined) throw new Error(`conversation.input: session "${id}" resolved no binding`)
    return this.shellFor(binding)
  }

  /**
   * The InputBar-exclusive keyboard command face: the shell
   * satisfies it structurally; package-internal — handed through the
   * composer-bar entry's inject, never across a plugin boundary.
   * @param id - session id.
   * @returns the shell as the keyboard face.
   */
  keyboard(id: SessionId): ComposerKeyboard {
    return this.shell(id)
  }

  /**
   * Submit empty input to retry a failed generation through the ordinary composer. Stale
   * failures, active work, and drafts keep their current input unchanged.
   * @param id - retained ordinary Session identity.
   * @param failureSeq - failed turn/end sequence the displayed button addresses.
   */
  retry(id: SessionId, failureSeq: SessionSeq): void {
    const binding = this.sessions().binding(id)
    if (binding === undefined
      || binding.session.projections.faceOf('conversationContinuation').getSnapshot() !== failureSeq) return
    const session = binding.session.getSnapshot()
    const shell = this.shellFor(binding)
    const input = shell.snapshot
    const inbox = binding.session.projections.faceOf('inbox').getSnapshot() as InboxState | undefined
    if (session.running || session.removed || session.openState !== 'open' || session.subagent !== null
      || session.pendingSubmissions.length > 0 || input.phase !== 'plain'
      || input.draft.trim() !== '' || input.attachmentIds.length > 0
      || (inbox?.['next-turn'].length ?? 0) > 0
      || inbox?.['next-step'].some(message => message.source.kind === 'user')
      || this.conversation().blocks.storeFor(id).getSnapshot() !== undefined) return
    shell.submit('queue', 'click', true)
  }

  /**
   * Query file intake without creating a Session input.
   * @param id - target Session.
   * @returns whether its mounted composer currently accepts files.
   */
  canPickFiles(id: SessionId): boolean {
    const binding = this.sessions().binding(id)
    return binding !== undefined && this.shells.get(binding)?.canPickFiles() === true
  }

  /**
   * Open the target composer's file dialog under its live intake policy.
   * @param id - target Session.
   */
  pickFiles(id: SessionId): void {
    const binding = this.sessions().binding(id)
    if (binding !== undefined) this.shells.get(binding)?.pickFiles()
  }

  /**
   * Resolve the optional slash controller for composer chrome that launches
   * the shared candidate menu without typing a trigger.
   * @param id - session id.
   * @returns the resident controller, or undefined when no trigger provider is installed.
   */
  inputTriggers(id: SessionId): InputTriggerController | undefined {
    const binding = this.sessions().binding(id)
    return binding === undefined ? undefined : this.controller(binding.ctx)
  }

  /**
   * Default sink: prompt while the composer holds the sent draft. The session
   * is always a real host entity (materialized when its workspace was picked),
   * so there is exactly one path; a refused or failed prompt is an ordinary
   * prompt failure (banner via promptError, draft kept in the composer).
   */
  private sink(
    session: SessionFace,
    text: string,
    attachmentIds: readonly DraftAttachmentId[],
    mode: InputSubmitMode,
    signal: AbortSignal,
    accept: () => void,
  ): Promise<SubmitOutcome> {
    if (text === '' && attachmentIds.length === 0) {
      return session.prompt([], mode, signal).then(result => result.ok ? { kind: 'success' } : { kind: 'error' })
    }
    return this.conversation().sendSession(session, text, attachmentIds, mode, signal, accept)
  }

  /**
   * Submit pending rows in FIFO order. An Agent may stop or claim a row before its request arrives,
   * including during a repeated gesture. Ignore those two outcomes and report other failures once.
   * @param session - the addressed host session.
   * @param shell - the resident shell (notice outlet).
   */
  private async steerQueue(session: SessionFace, shell: SessionInputShell): Promise<void> {
    const inbox = session.projections.faceOf('inbox').getSnapshot() as InboxState | undefined
    const queued = inbox?.['next-turn'] ?? []
    if (queued.length === 0) return
    for (const item of queued) {
      const result = await session.updateQueue(item.id, { kind: 'steer' })
      if (result.ok) continue
      if (result.error.code === 'session/steer-unavailable' || result.error.code === 'session/queue-item-not-found') return
      shell.notify('error', this.t('queue.steerFailed'))
      return
    }
  }

  private controller(actx: Context): InputTriggerController | undefined {
    if (this.sessions().sessionOf(actx) === undefined) return undefined
    const inputTriggers = this.rootCtx.get('inputTriggers')
    return inputTriggers?.sessionOf(actx)
  }

  private popup(actx: Context): CommandPopup | undefined {
    if (this.sessions().sessionOf(actx) === undefined) return undefined
    return this.rootCtx.get('commandUi')?.popupFor(actx)
  }

  private sessions(): ISessions {
    const sessions = this.rootCtx.get('sessions')
    if (sessions === undefined) throw new Error('conversation.input: sessions service unavailable')
    return sessions
  }

  private conversation(): ConversationAttachmentFace {
    const conversation = this.rootCtx.get('conversation') as ConversationAttachmentFace | undefined
    if (conversation === undefined) throw new Error('conversation.input: conversation service unavailable')
    return conversation
  }
}
