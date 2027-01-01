/** Colours and type sets; the layout is the same in all. Each is a block in globals.css. */
export const THEMES = [
  { id: 'radar', label: 'Radar', swatch: '#5dff9d' },
  { id: 'terrain', label: 'Terrain', swatch: '#ff7a3c' },
  { id: 'drone', label: 'Drone', swatch: '#ffd60a' },
] as const

export type ThemeId = (typeof THEMES)[number]['id']

export const DEFAULT_THEME: ThemeId = 'radar'
export const THEME_KEY = 'theme'

/** Runs before the first paint, so a reader's theme never follows a flash of the default. */
export const THEME_SCRIPT = `try{var t=localStorage.getItem('${THEME_KEY}');if(${JSON.stringify(THEMES.map((t) => t.id))}.includes(t))document.documentElement.dataset.theme=t}catch(e){}`
