import React, { useState } from 'react'
import { Keyboard, Search, X } from 'lucide-react'
import { useEditorStore } from '../store/editorStore'
import { SHORTCUT_GROUPS } from '../utils/editorShortcuts'
import { shortcutLabel } from '../utils/shortcutProfiles'
import './WorkspaceDialogs.css'

const normalize = (text: string) => text.toLowerCase().replace(/\s/g, '')

function ShortcutReference({ close }: { close: () => void }) {
  const profile = useEditorStore(s => s.shortcutProfile)
  const setProfile = useEditorStore(s => s.setShortcutProfile)
  const [category, setCategory] = useState('')
  const [query, setQuery] = useState('')
  const keyword = normalize(query)
  const groups = SHORTCUT_GROUPS.map(g => ({
    ...g,
    items: g.items.map(([keys, description]) => [shortcutLabel(profile, keys), description]).filter(([key, description]) =>
      normalize(g.title + key + description).includes(keyword)),
  }))
  const all = groups.reduce((n, g) => n + g.items.length, 0)
  const shown = groups.filter(g => (!category || category === g.title) && g.items.length)

  return <div className="vc-dialog-shade" onClick={close} onKeyDown={e => {
    if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
      e.stopPropagation()
      close()
    }
  }}>
    <section className="vc-work-dialog vc-shortcuts" role="dialog" aria-modal="true"
      aria-labelledby="vc-keyboard-title" onClick={e => e.stopPropagation()}>
      <header>
        <h2 id="vc-keyboard-title"><Keyboard size={20} />快捷键速查</h2>
        <select aria-label="快捷键方案" className="vc-btn" value={profile}
          onChange={e => setProfile(e.target.value === 'fcp' ? 'fcp' : 'vlogcut')}>
          <option value="vlogcut">VlogCut 默认</option>
          <option value="fcp">Final Cut Pro X 常用键位</option>
        </select>
        <label className="vc-dialog-search">
          <Search size={15} />
          <input type="search" autoFocus aria-label="搜索快捷键或操作" placeholder="搜索按键或操作名称"
            value={query} onChange={e => { setQuery(e.target.value); setCategory('') }} />
        </label>
        <button className="vc-btn" onClick={close} title="关闭 (Esc)" aria-label="关闭快捷键速查"><X size={18} /></button>
      </header>
      <div className="vc-shortcut-body">
        <nav aria-label="快捷键分类">
          <button onClick={() => setCategory('')} aria-pressed={!category}>全部<span>{all}</span></button>
          {groups.map(g => <button key={g.title} aria-pressed={category === g.title} disabled={!g.items.length}
            onClick={() => setCategory(g.title)}>{g.title}<span>{g.items.length}</span></button>)}
        </nav>
        <div className="vc-hotkey-list" key={category + '/' + keyword} tabIndex={0}>
          {!shown.length && <div className="vc-draft-empty">
            没有匹配的快捷键
            <button className="vc-btn" onClick={() => setQuery('')}>清空搜索</button>
          </div>}
          {shown.map(g => <section key={g.title}>
            <h3>{g.title}</h3>
            {g.items.map(([key, description]) => <div className="vc-hotkey-row" key={key}>
              <span>{description}</span>
              <span className="vc-hotkey-keys">
                {key.split(' / ').map((binding, i) => <React.Fragment key={binding}>
                  {i > 0 && <small>或</small>}
                  <kbd>{binding}</kbd>
                </React.Fragment>)}
              </span>
            </div>)}
          </section>)}
        </div>
      </div>
    </section>
  </div>
}

export const ShortcutsModal: React.FC = () => {
  const open = useEditorStore(s => s.shortcutsModalOpen)
  const setOpen = useEditorStore(s => s.setShortcutsModalOpen)
  return open ? <ShortcutReference close={() => setOpen(false)} /> : null
}
