import type { Context } from '@deepseek-ai/cordis'
import type { DraftSnapshot } from './contract/draft-editor.ts'
import { parseStoredDraft } from './draft.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    conversationDraftOwners: {
      key(session: string): string | null
      subscribe(listener: () => void): () => void
    }
  }
}

export function scopedDrafts(): boolean {
  return (globalThis as typeof globalThis & { dshDesktop?: { scopedDrafts?: boolean } }).dshDesktop?.scopedDrafts === true
}

export function draftKey(ctx: Context, id: string): string | null {
  const owner = ctx.get('conversationDraftOwners')?.key(id)
  return owner ? 'dsh.scoped-draft.v1.' + owner : null
}

export function readScoped(key: string | null): DraftSnapshot | undefined {
  if (!key) return
  try {
    const raw = localStorage.getItem(key)
    return raw === null ? { text: '', references: [] } : parseStoredDraft(JSON.parse(raw))
  } catch {
    return undefined
  }
}

export function saveScoped(key: string, draft: DraftSnapshot): boolean {
  try {
    if (!draft.text && !draft.references.length && !draft.quotes?.length && !draft.command) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(draft))
    return true
  } catch {
    return false
  }
}