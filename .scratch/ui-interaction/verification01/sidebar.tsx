// Isolated authored fixtures. Real production sidebar; no user project services.
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { WorkbenchCommandSidebar } from '../../../src/ui/features/workbench/workbench-command-sidebar'
import { WorkbenchMotion } from '../../../src/ui/features/workbench/workbench-motion'
import type { WorkbenchDestination } from '../../../src/ui/features/workbench/workbench-command-center-types'
import '../../../src/ui/styles/globals.css'

const projects = ['s1', 's2', 'ordinary'].map((projectId) => ({ projectId, displayName: projectId === 'ordinary' ? '独立项目' : `项目${projectId}`, availability: 'available', storageMode: 'isolated-project', statusSummary: { state: 'idle' } }))
const group = { seriesId: 'series', name: '这是需要截断但不能挤走角标和管理按钮的很长多季项目名称', deleting: false,
  seasons: [{ projectId: 's1', name: '旧名称', seasonNumber: 1, sealed: false, conflict: false }, { projectId: 's2', name: '这是一个很长的季名称', seasonNumber: 30, sealed: true, conflict: true }] }
function Harness() {
  const [active, setActive] = React.useState('s1')
  const [destination, setDestination] = React.useState<WorkbenchDestination>('monitor')
  const [events, setEvents] = React.useState<string[]>([])
  const record = (event: string) => setEvents((current) => [...current, event])
  const [busy, setBusy] = React.useState(false)
  const fixtureProjects = projects.map((project) => ({ ...project, statusSummary: { state: busy && project.projectId === 's1' ? 'running' : 'idle' } }))
  return <WorkbenchMotion reduced={false}><div className="command-root"><section className="command-shell">
    <WorkbenchCommandSidebar activeProjectId={active} deleteDisabled={busy} renameDisabled={busy} destination={destination}
      destinationButtonRefs={React.useRef(new Map())} fileInputRef={React.useRef(null)} projects={fixtureProjects} projectsLoading={false}
      onCreate={() => record('create')} onDelete={(id) => record('delete:' + id)} onRename={(id) => record('rename:' + id)} onImportScreenplay={(file) => record('import:' + file.name)}
      onDirectory={(id, kind) => record('directory:' + id + ':' + kind)} navigate={(id, next = 'monitor') => { setActive(id); setDestination(next); record('navigate:' + id + ':' + next) }}
      multi={{ groups: [group], selectedGroupId: null, activeGroup: active === 'ordinary' ? null : group, loading: false, error: '', busy: false,
        selectGroup: () => record('BAD-parent-navigation'), convert: () => record('convert'), add: (g) => record('add:' + g.seriesId),
        rename: (g) => record('rename-group:' + g?.seriesId), remove: (g) => record('delete-group:' + g?.seriesId), renumber: (g, s) => record('renumber:' + s.projectId) }} />
    <main className="command-main"><h1>侧栏交互隔离验收</h1><p data-testid="workspace">{active}/{destination}</p>
      <button onClick={() => setBusy(!busy)}>切换运行状态</button><pre data-testid="events">{events.join('\n')}</pre></main>
  </section></div></WorkbenchMotion>
}
createRoot(document.getElementById('root')!).render(<Harness />)
