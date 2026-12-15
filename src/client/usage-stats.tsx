import { memo, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent } from 'react'
import type { UsageHistory } from '../types.ts'
import type { T } from './locales.ts'
import { numberFormat } from './numbers.ts'
import { particleCount, particleDaysPerWeek, particleWeeks, particles, usageModel, type ParticleMode, type UsageModel } from './usage-model.ts'

const paletteKey = 'dsh.usage-statistics.particle-color.v1'
const presets = [['','themeColor'],['#8b6ccf','violetColor'],['#447fcb','blueColor'],['#369f97','tealColor'],['#c69749','amberColor'],['#ca758f','roseColor']] as const
let fallback = ''
const readColor = () => {
  try { const value = localStorage.getItem(paletteKey) ?? ''; return /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : '' } catch { return fallback }
}
const subscribe = (notify: () => void) => { window.addEventListener('storage', notify); return () => window.removeEventListener('storage', notify) }
const chooseColor = (value: string) => {
  fallback = value
  try { if (value) localStorage.setItem(paletteKey, value); else localStorage.removeItem(paletteKey) } catch { /* Renderer storage may be unavailable. */ }
  window.dispatchEvent(new StorageEvent('storage', { key: paletteKey, newValue: value || null }))
}
function Palette({ color, t }: { color: string; t: T }) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLSpanElement>(null), input = useRef<HTMLInputElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const restore = useRef(false)
  const close = () => { restore.current = true; setOpen(false) }
  const preset = presets.find(([hex]) => hex === color)
  const custom = !preset
  useLayoutEffect(() => {
    if (!open) {
      if (restore.current) trigger.current?.focus({preventScroll:true})
      restore.current = false
      return
    }
    root.current?.querySelector<HTMLButtonElement>('[aria-pressed=true]')?.focus({preventScroll:true})
    const outside = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      close()
    }
    const picker = input.current
    const commit = () => { if (picker) chooseColor(picker.value); close() }
    picker?.addEventListener('change', commit)
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside, true)
    window.addEventListener('keydown', escape, true)
    return () => {
      picker?.removeEventListener('change', commit)
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside, true)
      window.removeEventListener('keydown', escape, true)
    }
  }, [open])
  function navigate(event: KeyboardEvent<HTMLSpanElement>) {
    const buttons = Array.from(event.currentTarget.querySelectorAll('button'))
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const next = event.key === 'ArrowRight' ? (index + 1) % buttons.length :
      event.key === 'ArrowLeft' ? (index + buttons.length - 1) % buttons.length :
      event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : -1
    if (next >= 0) { event.preventDefault(); buttons[next].focus({preventScroll:true}) }
  }
  return <span className="dd-usage-palette" ref={root}>
    <button type="button" ref={trigger} className="dd-palette-trigger" hidden={open} aria-expanded={open}
      title={preset ? t(preset[1]) : color}
      onClick={() => setOpen(true)}>
      <span aria-hidden="true"><i/><i/><i/></span>{t('colorMenu')}
    </button>
    {open && <span className="dd-palette-tray" role="group" aria-label={t('particleColor')} onKeyDown={navigate}>
      {presets.map(([hex,key]) => <button type="button" key={key} aria-pressed={color === hex}
        title={t(key)} aria-label={t(key)} onClick={() => {chooseColor(hex); close()}}>
        <i style={{backgroundColor:hex || 'var(--dd-accent)'}}/>
      </button>)}
      <span className="dd-separator" aria-hidden="true"/>
      <button type="button" aria-pressed={custom} title={custom ? color : t('customColor')} aria-label={t('customColor')} onClick={() => input.current?.click()}>
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16"><path d="M2 8h12M8 2v12" stroke="currentColor" strokeWidth="1.5"/></svg>
      </button>
      <button type="button" title={t('closePalette')} aria-label={t('closePalette')} onClick={close}>
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16"><path d="m3 3 10 10M13 3 3 13" stroke="currentColor" strokeWidth="1.5"/></svg>
      </button>
      <input hidden ref={input} type="color" aria-label={t('customColor')} defaultValue={color || presets[2][0]} />
    </span>}
  </span>
}

const modes = ['daily','weekly','cumulative'] as const
const particleGrid = { '--dd-particle-rows': particleDaysPerWeek, '--dd-particle-columns': particleWeeks } as CSSProperties
const clock = (h: number) => String(h).padStart(2,'0') + ':00'
function moveCell(e: KeyboardEvent<HTMLButtonElement>, index: number, count: number, columns: boolean) {
  const offset: Record<string,number> = columns ? {ArrowLeft:-particleDaysPerWeek,ArrowRight:particleDaysPerWeek,ArrowUp:-1,ArrowDown:1} : {ArrowLeft:-1,ArrowRight:1}
  const next = e.key==='Home' ? 0 : e.key==='End' ? count-1 : e.key in offset ? Math.min(count-1, Math.max(0, index+offset[e.key])) : undefined
  if (next === undefined) return
  e.preventDefault()
  e.currentTarget.parentElement?.querySelector<HTMLButtonElement>('[data-index="'+next+'"]')?.focus({preventScroll:true})
}
function duration(ms: number | null, zh: boolean) {
  if (ms === null) return '—'
  const minutes = Math.floor(ms / 60000), hours = Math.floor(minutes / 60)
  if (hours >= 24) return Math.floor(hours / 24) + (zh ? '天 ' : 'd ') + hours % 24 + (zh ? '时' : 'h')
  if (hours) return hours + (zh ? '时 ' : 'h ') + minutes % 60 + (zh ? '分' : 'm')
  return minutes + (zh ? '分' : 'm')
}
function ParticleChart({model, t, palette}: { model: UsageModel | null; t: T; palette: string }) {
  const [mode, setMode] = useState<ParticleMode>('daily'), [cursor,setCursor] = useState<number | null>(null)
  const [hover,setHover] = useState<number | null>(null), [pinned,setPinned] = useState<number | null>(null)
  const locale = t('numberLocale'), {exact} = numberFormat(locale)
  const cells = useMemo(()=>model ? particles(model,mode) : [],[model,mode])
  const months = useMemo(()=>{
    if (!model) return []
    const fmt = new Intl.DateTimeFormat(locale,{month:'short',timeZone:'UTC'})
    return model.days.filter((day,i)=>!i || day.date.slice(0,7)!==model.days[i-1].date.slice(0,7)).slice(-12)
      .map(day=>({ date:day.date, name:fmt.format(new Date(day.date+'T00:00:00Z')) }))
  },[model,locale])
  const choose = (m: ParticleMode) => { setMode(m); setHover(null); setPinned(null) }
  const caption = (v: (typeof cells)[number]) => (mode==='daily' ? v.date : mode==='weekly' ? v.from+' – '+v.to : t('through')+' '+v.to) + ' · ' + (v.value === null ? t('noUsage') : exact(v.value)+' Token')
  const reading = hover ?? pinned, shown = reading !== null ? cells[reading] : null
  const selected = cursor ?? cells.findIndex(v=>v.date===model?.today)
  return <div className="dd-usage-activity">
    <div className="dd-usage-row"><div className="dd-usage-title"><h3>{t('tokenActivity')}</h3><Palette color={palette} t={t}/></div>
      <div className="dd-usage-tabs" role="tablist" aria-label={t('tokenActivity')}>{modes.map((m,i)=><button type="button" role="tab" key={m} id={'dd-usage-'+m}
        aria-controls="dd-particle-panel" aria-selected={mode===m} tabIndex={mode===m?0:-1} onClick={()=>choose(m)} onKeyDown={e=>{
          const j=e.key==='ArrowLeft'?(i+2)%3:e.key==='ArrowRight'?(i+1)%3:e.key==='Home'?0:e.key==='End'?2:-1
          if(j>=0){e.preventDefault();choose(modes[j]);e.currentTarget.parentElement?.querySelectorAll('button')[j]?.focus({preventScroll:true})}
        }}>{t(m)}</button>)}</div>
    </div>
    <div id="dd-particle-panel" role="tabpanel" aria-labelledby={'dd-usage-'+mode} className="dd-particle-panel">
      <div className="dd-particles" style={particleGrid} aria-label={t('particleRange')} role="group" onMouseLeave={()=>setHover(null)}>
        {model ? cells.map((v,i)=><button type="button" className="dd-particle" data-date={v.date} data-index={i} data-level={Math.ceil(v.level * 4 / 5)} data-tokens={v.value??undefined} key={v.date}
          tabIndex={i===selected?0:-1} aria-label={caption(v)} onMouseEnter={()=>setHover(i)} onFocus={()=>{setCursor(i);setHover(i)}} onBlur={()=>setHover(null)}
          onClick={()=>setPinned(prev=>prev===i?null:i)} onKeyDown={e=>{if(e.key==='Escape'){setPinned(null);setHover(null)}else moveCell(e,i,particleCount,true)}}/>)
          : Array.from({length:particleCount},(_,i)=><i key={i} className="dd-particle" aria-hidden="true"/>)}
      </div>
      <div className="dd-usage-months" aria-hidden="true">{months.map(m=><span key={m.date}>{m.name}</span>)}</div>
      <div className="dd-particle-meta">
        {shown ? <span role="tooltip">{caption(shown)}</span> : <span>{t('particleRange')}</span>}
        <span className="dd-scale" aria-hidden="true">{t('less')}{[0,1,2,3,4].map(n => <i key={n} data-level={n}/>)}{t('moreHeat')}</span>
      </div>
    </div>
  </div>
}
function Hourly({model,t,refresh,busy,zone}: {model: UsageModel | null; t:T; refresh:()=>void; busy:boolean; zone?:string}) {
  const [focus,setFocus] = useState(0), [hover,setHover]=useState<number|null>(null), [pinned,setPinned]=useState<number|null>(null)
  const {compact,exact}=numberFormat(t('numberLocale')), values=model?.hours ?? Array<number|null>(24).fill(null)
  const max=Math.max(0,...values.map(v=>v??0)), total=values.reduce<number|null>((n,v)=>v===null?n:(n??0)+v,null)
  const hourLabel=(h:number)=>clock(h)+'–'+clock(h+1)+' · '+(values[h]===null?t('noUsage'):exact(values[h]!)+' Token')
  const reading=hover??pinned
  const peak=max ? t('peak')+' '+hourLabel(values.indexOf(max)) : total===null?t('noUsage'):'0 Token'
  const overview=zone ? peak+' · '+zone : peak
  return <section className="dd-usage-hourly" aria-label={t('hourActivity')}>
    <div className="dd-usage-row"><div className="dd-usage-title"><h3>{t('hourActivity')}</h3><small>{t('today')} · {model?.today.slice(5).replace('-','/') ?? '—'}</small></div>
      <div className="dd-hour-meta" title={overview}><small>{t('dayTotal')}</small> <strong title={total!==null?exact(total)+' Token':undefined}>{total===null?'—':compact(total)}</strong> {total!==null && <small>Token</small>}
        <button type="button" aria-label={t('refresh')} title={t('refresh')} disabled={busy} onClick={refresh}><svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true"><path d="M12.8 6A5 5 0 1 0 13 9M13 2v4H9" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"/></svg></button>
      </div></div>
    <div className="dd-hour-plot"><div className="dd-hour-guide" aria-hidden="true"><span>{max?compact(max):''}</span><span>0</span></div>
      <div className="dd-hour-bars" role="group" aria-label={t('hourActivity')} aria-description={overview} onMouseLeave={()=>setHover(null)}>
        {reading!==null && <div className="dd-hour-tip" role="tooltip">{max > 0 && values[reading]===max ? t('peak')+' ' : ''}{hourLabel(reading)}
          {zone && <small>{zone}</small>}
        </div>}
        {values.map((v,h)=><button type="button" key={h} data-index={h} data-tokens={v??undefined} data-peak={!!max&&v===max||undefined} tabIndex={focus===h?0:-1}
          aria-label={hourLabel(h)} onMouseEnter={()=>setHover(h)} onFocus={()=>{setFocus(h);setHover(h)}} onBlur={()=>setHover(null)}
          onClick={()=>setPinned(prev=>prev===h?null:h)} onKeyDown={e=>{if(e.key==='Escape'){setHover(null);setPinned(null)}else moveCell(e,h,24,false)}}>
          {v!==null && <i data-zero={v===0||undefined} style={{height:max?v/max*100+'%':'0%'}}/>}</button>)}
      </div><div className="dd-hour-axis" aria-hidden="true">{values.map((_,i)=><span key={i}>{i%3===0||i===23?clock(i).slice(0,2):''}</span>)}</div>
    </div>
  </section>
}
export const UsageStatistics = memo(function UsageStatistics({history,today,project,archived,zone,t,refresh,busy}: {
  history?: UsageHistory[]; today?:string; project:string; archived:boolean; zone?:string; t:T; refresh:()=>void; busy:boolean
}) {
  const model=useMemo(()=>history&&today?usageModel(history,today,project,archived):null,[history,today,project,archived])
  const palette = useSyncExternalStore(subscribe,readColor), locale = t('numberLocale')
  const {parts,exact} = numberFormat(locale)
  const metrics = [
    [t('totalTokens'),model?.total],[t('peakDaily'),model?.peak],[t('longestSession'),model?.longestMs],
    [t('currentStreak'),model?.current],[t('longestStreak'),model?.longest]
  ] as const
  function metric(index: number, value: number) {
    if (index < 2) {
      const {number, scale} = parts(value)
      return <>{number}{scale && <small>{scale}</small>}</>
    }
    if (index === 2) return duration(value, locale === 'zh-CN').split(' ').map(part =>
      <span key={part}>{part.slice(0,-1)}<small>{part.slice(-1)}</small></span>)
    return <>{exact(value)}<small>{t('dayUnit')}</small></>
  }
  return <section className="dd-feature dd-usage-card" aria-labelledby="dd-usage-title" style={{'--du-accent':palette||'var(--dd-accent)'} as CSSProperties}>
    <div className="dd-card-head"><h2 id="dd-usage-title">{t('heatTitle')}</h2><small>{t('allHistory')}</small></div>
    <dl className="dd-usage-metrics">{metrics.map(([label,v],i) =>
      <div key={label}><dt>{label}</dt>
        <dd title={v == null ? undefined : i < 2 ? exact(v)+' Token' : i === 2 ? duration(v,locale==='zh-CN') : exact(v)+t('dayUnit')}>
          {v == null ? '—' : metric(i,v)}
        </dd>
      </div>)}</dl>
    <div className="dd-usage-panels"><ParticleChart model={model} t={t} palette={palette}/>
      <Hourly model={model} t={t} refresh={refresh} busy={busy} zone={zone}/></div>
  </section>
})
