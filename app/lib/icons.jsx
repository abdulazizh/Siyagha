'use client'

// Gold Ledger icon set — geometry taken verbatim from the V0.7 prototype
// (siyagha-prototype-v0.7.html). One 24x24 stroked path per name.
const PATHS = {
  home: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  scan: 'M4 8V4h4m8 0h4v4m0 8v4h-4m-8 0H4v-4M7 8v8m3-8v8m4-8v8m3-8v8',
  box: 'm3 7 9-4 9 4v10l-9 4-9-4ZM3 7l9 4 9-4M12 11v10M7.5 5l9 4',
  users: 'M10 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM3 20v-2a7 7 0 0 1 14 0v2M16 5a3 3 0 0 1 0 6m3 3a5 5 0 0 1 2 4v2',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM5 21v-1a7 7 0 0 1 14 0v1M19 15h3M20.5 13.5v3',
  audit: 'M7 4h10a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM9 4V2h6v2m-7 9 3 3 5-6',
  settings: 'M12 12a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM10 3l-1 3-3 1-3-1-1 4 3 2v2l-2 2 2 4 3-1 2 1 1 3 4-1 1-3 2-1 3 1 2-4-3-2v-2l2-2-2-4-3 1-2-1-1-3z',
  plus: 'M12 5v14M5 12h14',
  search: 'M10 10a6 6 0 1 0 0-12 6 6 0 0 0 0 12zm5 5 5 5',
  moon: 'M20 15A8 8 0 0 1 9 4a8.5 8.5 0 1 0 11 11Z',
  sun: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 2v2m0 16v2M2 12h2m16 0h2M5 5l2 2m10 10 2 2M19 5l-2 2M7 17l-2-2',
  panel: 'M3 4h18v16H3zM15 4v16',
  chev: 'm15 6-6 6 6 6',
  close: 'm6 6 12 12M18 6 6 18',
  check: 'm5 12 4 4L19 6',
  print: 'M6 9V3h12v6M6 17H3v-7h18v7h-3M6 14h12v7H6Z',
  wallet: 'M4 6h15v14H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2l13-2v4m-1 5h5v5h-5a2.5 2.5 0 0 1 0-5Z',
  back: 'm9 5 7 7-7 7',
  return: 'm8 4-5 5 5 5M3 9h12a6 6 0 0 1 0 12',
  swap: 'M4 7h16l-4-4m4 14H4l4 4M20 7l-4 4M4 17l4-4',
  file: 'M6 2h8l5 5v15H6ZM14 2v6h5M9 13h7m-7 4h7',
  download: 'M12 3v12m-5-5 5 5 5-5M4 17v4h16v-4',
  gem: 'm3 8 4-5h10l4 5-9 13ZM3 8h18M7 3l5 18 5-18',
  clock: 'M12 7v6l4 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7-10-7-10-7ZM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  lock: 'M7 10V7a5 5 0 0 1 10 0v3M5 10h14v11H5z',
  shield: 'M12 3l8 3v6c0 4.5-3.2 7.8-8 9-4.8-1.2-8-4.5-8-9V6z',
  clipboard: 'M9 4h6v3H9zM7 5H5v16h14V5h-2M9 12h6M9 16h4',
  refresh: 'M20 11a8 8 0 1 0-2 6m2 2v-6h-6',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 11v6M14 11v6',
  copy: 'M8 8h11v13H8zM5 16H4V3h11v1',
  bell: 'M6 9a6 6 0 0 1 12 0v5l2 3H4l2-3zM10 21h4',
  filter: 'M3 5h18l-7 8v6l-4 2v-8z',
  scale: 'M12 3v18M5 7h14M5 7l-3 7h6zM19 7l-3 7h6z',
  tag: 'M3 3h8l10 10-8 8L3 11zM7.5 7.5h.01',
  receipt: 'M5 3h14v18l-3-2-4 2-4-2-3 2zM9 8h6M9 12h6',
  // The prototype has no dedicated edit glyph: icon('edit') falls back to the
  // gem mark. The same fallback is kept here so the weight-correction button
  // looks exactly like the model.
  edit: 'm3 8 4-5h10l4 5-9 13ZM3 8h18M7 3l5 18 5-18',
}

// The brand mark used by the prototype shell: a cut gem, 40x46.
export function BrandMark({ className = 'brandmark' }) {
  return (
    <svg className={className} viewBox="0 0 120 96" role="img" aria-label="صياغة">
      <polygon fill="#8EA6CC" points="54,22 96,22 96,36 68,36" />
      <polygon fill="#F7F6F3" points="54,22 68,36 68,60 54,60" />
      <polygon fill="#F7F6F3" points="96,22 110,36 110,74 96,60" />
      <polygon fill="#D96B4A" points="12,60 96,60 110,74 26,74" />
      <polygon fill="#D96B4A" points="32,48 46,34 46,60 32,60" />
    </svg>
  )
}

export default function Icon({ name, size = 19, className = '', strokeWidth = 1.7 }) {
  const d = PATHS[name]
  if (!d) return null
  return (
    <svg className={className ? `icon ${className}` : 'icon'} width={size} height={size} viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round"
      aria-hidden="true" focusable="false">
      <path d={d} />
    </svg>
  )
}

export function hasIcon(name) { return Boolean(PATHS[name]) }
