import { useState } from 'react'
import type { T } from './locales.ts'

export function Chevron({ back = false }: { back?: boolean }) {
  return <svg className="dd-chevron" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
    <path d={back ? 'm10 3-5 5 5 5' : 'm6 3 5 5-5 5'} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
  </svg>
}

type ProjectProps = {
  choices: [string, string][]; project: string; t: T; label: string
  selectProject: (id: string) => void; open?: (button: HTMLButtonElement) => void
}
export function ProjectFilter({ choices, project, t, label, selectProject, open }: ProjectProps) {
  const [query, setQuery] = useState('')
  const term = query.trim().toLocaleLowerCase()
  const search = !open && choices.length > 12
  const visible = search && term ? choices.filter(([,name]) => name.toLocaleLowerCase().includes(term)) : choices
  const selected = choices.find(([id]) => id === project)?.[1]
  if (open && choices.length > 5) return <div className="dd-project dd-group">
    <button type="button" className="dd-project-link" onClick={e => open(e.currentTarget)}>
      <span>{t('project')}</span><span title={selected}>{selected}</span><Chevron/>
    </button>
  </div>
  return <>
    {search && <input type="search" className="dd-search" aria-label={t('searchProjects')} placeholder={t('searchProjects')}
      value={query} onChange={e => setQuery(e.target.value)} />}
    {visible.length ? <div className={open ? 'dd-project dd-chips' : 'dd-project-list dd-group'} role="group" aria-label={label}>
      {visible.map(([id,name]) => <button type="button" key={id} aria-pressed={id === project} title={name} onClick={() => selectProject(id)}>
        <span>{name}</span>
        {!open && id === project && <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16"><path d="m2 8 4 4 8-8" stroke="currentColor" strokeWidth="1.5" fill="none"/></svg>}
      </button>)}
    </div> : <p role="status">{t('noData')}</p>}
  </>
}
