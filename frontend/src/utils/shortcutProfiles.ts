export type ShortcutProfile = 'vlogcut' | 'fcp'
const profileKey = 'vlogcut.keyboard.v1'

export function readProfile(): ShortcutProfile {
  try {
    return localStorage.getItem(profileKey) === 'fcp' ? 'fcp' : 'vlogcut'
  } catch {
    return 'vlogcut'
  }
}

export function saveProfile(profile: ShortcutProfile) {
  try {
    localStorage.setItem(profileKey, profile)
    return true
  } catch {
    return false
  }
}

// Bindings observed in the Windows editor with Final Cut Pro X selected.
// Keep the alternate combinations non-overlapping, especially X and Shift+X.
const alternate: Record<string, string> = {
  'Ctrl + B': 'X',
  'X': 'Shift + X',
  'Shift + A': ']',
  'Alt + A': '[',
}

export function shortcutLabel(profile: ShortcutProfile, keys: string) {
  return profile === 'fcp' ? alternate[keys] ?? keys : keys
}
