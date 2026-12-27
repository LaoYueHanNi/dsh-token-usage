export interface ChangelogItem {
  title: string
  body: string
  subItems: string[]
}

export interface ChangelogSection {
  heading: string
  items: ChangelogItem[]
}

export interface ChangelogRelease {
  version: string
  date: string
  sections: ChangelogSection[]
}

const RELEASE_RE = /^##\s+\[([^\]]+)\](?:\s*-\s*(\S+))?\s*$/
const SECTION_RE = /^###\s+(.+?)\s*$/
const TOP_ITEM_RE = /^-\s+(.+)$/
const SUB_ITEM_RE = /^\s{2,}-\s+(.+)$/
const BOLD_PREFIX_RE = /^\*\*(.+?)\*\*(?:[：:]\s*)?(.*)$/

/**
 * 解析仓库根目录 Keep a Changelog 格式的 CHANGELOG.md。
 * 自动忽略 [Unreleased] 节，保留全部已发布版本的日期、分类、条目与子条目。
 */
export function parseChangelogMarkdown(markdown: string): ChangelogRelease[] {
  const releases: ChangelogRelease[] = []
  let currentRelease: ChangelogRelease | null = null
  let currentSection: ChangelogSection | null = null
  let currentItem: ChangelogItem | null = null

  const lines = markdown.split(/\r?\n/)

  for (const rawLine of lines) {
    const releaseMatch = RELEASE_RE.exec(rawLine.trim())
    if (releaseMatch) {
      const version = (releaseMatch[1] ?? '').trim()
      const date = (releaseMatch[2] ?? '').trim()
      currentSection = null
      currentItem = null
      if (version.toLowerCase() === 'unreleased') {
        currentRelease = null
        continue
      }
      currentRelease = { version, date, sections: [] }
      releases.push(currentRelease)
      continue
    }

    if (!currentRelease) continue

    const sectionMatch = SECTION_RE.exec(rawLine.trim())
    if (sectionMatch) {
      currentSection = { heading: (sectionMatch[1] ?? '').trim(), items: [] }
      currentRelease.sections.push(currentSection)
      currentItem = null
      continue
    }

    const subMatch = SUB_ITEM_RE.exec(rawLine)
    if (subMatch && currentItem) {
      currentItem.subItems.push((subMatch[1] ?? '').trim())
      continue
    }

    const topMatch = TOP_ITEM_RE.exec(rawLine)
    if (topMatch) {
      if (!currentSection) {
        currentSection = { heading: '更新内容', items: [] }
        currentRelease.sections.push(currentSection)
      }
      const rawText = (topMatch[1] ?? '').trim()
      const boldMatch = BOLD_PREFIX_RE.exec(rawText)
      currentItem = boldMatch
        ? {
            title: (boldMatch[1] ?? '').trim(),
            body: (boldMatch[2] ?? '').trim(),
            subItems: [],
          }
        : { title: '', body: rawText, subItems: [] }
      currentSection.items.push(currentItem)
    }
  }

  return releases.filter((r) => r.sections.some((s) => s.items.length > 0))
}
