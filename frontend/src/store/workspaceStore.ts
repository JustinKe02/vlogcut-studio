import { create } from 'zustand'

export const layouts = { edit: '剪辑', preview: '专注预览', color: '专注调色', subtitles: '专注字幕' }
export type Layout = keyof typeof layouts
export type Axis = 'library' | 'settings' | 'timeline'
type Density = 'comfortable' | 'compact'
type Panels = Partial<Record<Axis, number>> & { hideLibrary: boolean; hideSettings: boolean }
type Preferences = { layout: Layout; density: Density; panels: Record<Layout, Panels> }
type Workspace = Preferences & {
  switchLayout: (layout: Layout) => void
  setDensity: (density: Density) => void
  setPanels: (change: Partial<Panels>) => void
  resetLayout: () => void
}

const key = 'vlogcut.workspace.v2'
const defaults: Record<Layout, Panels> = {
  edit: { hideLibrary: false, hideSettings: false },
  preview: { hideLibrary: true, hideSettings: true, timeline: 215 },
  color: { hideLibrary: true, hideSettings: false, settings: 410, timeline: 242 },
  subtitles: { hideLibrary: false, hideSettings: false, library: 426, settings: 356, timeline: 270 },
}

function readPreferences(): Preferences {
  const prefs: Preferences = { layout:'edit', density:'comfortable', panels:{...defaults} }
  try {
    const data = JSON.parse(localStorage.getItem(key) || 'null')
    if (data?.density === 'compact') prefs.density = 'compact'
    if (typeof data?.layout === 'string' && Object.hasOwnProperty.call(layouts, data.layout)) prefs.layout = data.layout
    for (const id of Object.keys(layouts) as Layout[]) {
      const raw = data?.panels?.[id] ?? (id === 'edit' ? JSON.parse(localStorage.getItem('vlogcut.workspace.sizes.v1') || '{}') : null)
      if (!raw) continue
      const panel = {...defaults[id]}
      for (const k of ['library','settings','timeline'] as const) if (Number.isFinite(raw[k])) panel[k] = raw[k]
      for (const k of ['hideLibrary','hideSettings'] as const) if (typeof raw[k] === 'boolean') panel[k] = raw[k]
      prefs.panels[id] = panel
    }
  } catch { /* Local preferences may be unavailable in a private webview. */ }
  return prefs
}

export const useWorkspace = create<Workspace>(set => ({
  ...readPreferences(),
  switchLayout: layout => set({layout}),
  setDensity: density => set({density}),
  setPanels: change => set(s => ({ panels: {...s.panels, [s.layout]:{...s.panels[s.layout], ...change}} })),
  resetLayout: () => set(s => ({panels: {...s.panels, [s.layout]:defaults[s.layout]}})),
}))

let pending: number | undefined
function save() {
  const {layout,density,panels} = useWorkspace.getState()
  try { localStorage.setItem(key, JSON.stringify({layout,density,panels})) } catch { /* optional */ }
  pending = undefined
}
if (typeof window !== 'undefined') {
  useWorkspace.subscribe(() => {
    window.clearTimeout(pending)
    pending = window.setTimeout(save, 160)
  })
  window.addEventListener('pagehide', () => { if (pending !== undefined) save() })
}
