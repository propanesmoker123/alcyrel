import { loadJSON, saveJSON } from './persist'
import { releaseVersion } from './releaseVersion'

/**
 * «Что нового»: the notes of the version being installed are kept, and shown once when that
 * version starts — a short summary with every update.
 */

interface Kept {
  version: string
  notes: string
}

const NAME = 'whats-new'
let taking = false

/** Before installing `version`: keep its notes for the first start after. */
export async function rememberWhatsNew(version: string, notes: string | undefined) {
  await saveJSON(NAME, notes?.trim() ? ({ version, notes: notes.trim() } satisfies Kept) : null)
}

/** The kept notes if `current` is the version they belong to — once; then they are forgotten. */
export async function takeWhatsNew(current: string): Promise<Kept | null> {
  if (taking) return null
  taking = true
  try {
    const kept = await loadJSON<Partial<Kept>>(NAME)
    const version = releaseVersion(current)
    if (!version || !kept || releaseVersion(kept.version) !== version || typeof kept.notes !== 'string') return null
    await saveJSON(NAME, null)
    return { version, notes: kept.notes }
  } finally {
    taking = false
  }
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|[\s(])\*([^*]+)\*(?=[\s).,;:!?]|$)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Release notes as a list: one point per clause or sentence, without raw Markdown or «Исправления:» lead-in. */
export function splitNotes(notes: string): string[] {
  const lines = notes
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^#{1,6}\s+/.test(l) && !/^---+$/.test(l))

  const out: string[] = []
  for (const rawLine of lines) {
    const isBullet = /^[-*•]\s+/.test(rawLine)
    const withoutPrefix = isBullet
      ? rawLine.replace(/^[-*•]\s+/, '')
      : rawLine.replace(/^[А-ЯЁA-Z][а-яёa-z]+:\s+/, '')
    const stripped = stripInlineMarkdown(withoutPrefix)
    if (!stripped) continue

    const parts = isBullet
      ? [stripped]
      : stripped.split(/;\s+|\.\s+(?=[А-ЯЁA-Z«"])/)

    for (const part of parts) {
      const clean = part.trim().replace(/[.;]+$/, '')
      if (!clean) continue
      out.push(clean[0].toUpperCase() + clean.slice(1))
    }
  }
  return out
}
