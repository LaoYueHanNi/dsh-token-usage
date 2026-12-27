/// <reference types="vite/client" />

declare const __PLUGIN_VERSION__: string
declare const __PLUGIN_PACKAGE__: string
declare const __PLUGIN_DSH_ENGINE__: string
declare const __PLUGIN_MODEL_COUNT__: number

declare module 'virtual:changelog' {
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
  export const CHANGELOG_RELEASES: ChangelogRelease[]
  export default CHANGELOG_RELEASES
}
