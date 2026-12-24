/**
 * Shared session title sanitizer across Codex, Antigravity (agy), and Pi.
 * Strips Orca worker preambles, XML wrappers, comments, and markdown prefixes
 * to yield a concise, single-line human-readable display name.
 */

const PLACEHOLDER_TITLES = new Set(['[redacted]', 'redacted', '(unknown)'])

const BOILERPLATE_BLOCKS: RegExp[] = [
  /<!--[\s\S]*?-->/g,
  /<environment_context>[\s\S]*?<\/environment_context>/gi,
  /<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi,
  /<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi,
  /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi,
  /\[Orca:\s*your other chats active in the last[^\]]*\]/gi,
]

const PURE_XML_TAG_LINE = /^<\/?[a-zA-Z0-9_:-]+(?:\s[^>]*)?\/?>$/

function isPlaceholder(s: string): boolean {
  return !s || PLACEHOLDER_TITLES.has(s.toLowerCase())
}

function truncateTitle(s: string, maxLen: number): string {
  if (s.length <= maxLen) return s
  if (maxLen <= 1) return s.slice(0, maxLen)
  return s.slice(0, maxLen - 1).trimEnd() + '…'
}

export function sanitizeSessionTitle(raw: string | null | undefined, maxLen = 72): string | null {
  if (typeof raw !== 'string') return null
  let text = raw.replace(/\r\n/g, '\n').trim()
  if (isPlaceholder(text)) return null

  const taskMarker = '=== TASK ==='
  const taskIdx = text.lastIndexOf(taskMarker)
  if (taskIdx >= 0) {
    text = text.slice(taskIdx + taskMarker.length).trim()
  }

  const reqStartMatch = /<USER_REQUEST>/i.exec(text)
  if (reqStartMatch) {
    const afterStart = text.slice(reqStartMatch.index + reqStartMatch[0].length)
    const reqEndMatch = /<\/USER_REQUEST>/i.exec(afterStart)
    text = (reqEndMatch ? afterStart.slice(0, reqEndMatch.index) : afterStart).trim()
  }

  for (const re of BOILERPLATE_BLOCKS) {
    text = text.replace(re, '\n')
  }

  // Handle truncated leading Orca preamble without closing bracket
  if (/^\[Orca:\s*your other chats active in the last/i.test(text.trim())) {
    return null
  }

  const lines = text.split('\n')
  let picked = ''
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    if (/^`{3,}/.test(line)) continue
    if (/^-{3,}$/.test(line)) continue
    if (PURE_XML_TAG_LINE.test(line)) continue

    let candidate = line
    const strippedHeading = candidate.replace(/^#{1,6}\s+/, '').trim()
    if (strippedHeading) candidate = strippedHeading
    const strippedBullet = candidate.replace(/^[-*•]\s+/, '').trim()
    if (strippedBullet) candidate = strippedBullet

    if (!isPlaceholder(candidate)) {
      picked = candidate
      break
    }
  }

  if (!picked) return null
  const collapsed = picked.replace(/\s+/g, ' ').trim()
  if (isPlaceholder(collapsed)) return null
  return truncateTitle(collapsed, maxLen)
}
