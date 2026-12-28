import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { projectResolver } from '../src/projects.ts'

const base = resolve('work')
const nested = join(base, 'project')
const other = resolve('workspace')
test('0.4 environment directory and 0.3 workspace path give identical project assignments', () => {
  const groups = [
    { id: 'parent', title: 'Parent', sessionIds: ['owned'], path: base },
    { id: 'child', title: '', sessionIds: [], path: nested },
  ]
  const legacy = projectResolver({ list: () => groups })
  const modern = projectResolver({
    list: () => groups.map(({path, ...ws}) => ({...ws,defaultEnvironmentId:ws.id})),
    environments: { mainDirectory: id => id === 'child' ? nested : base },
  })
  for (const lookup of [legacy, modern]) {
    assert.deepEqual(lookup('owned', nested), {projectId:'parent',project:'Parent'})
    assert.deepEqual(lookup('unknown', join(nested,'x')), {projectId:'child',project:'project'})
    assert.equal(lookup('unknown', nested).projectId,'child')
    assert.equal(lookup('x', nested+'-sibling').projectId,'parent')
    assert.equal(lookup('x', other).projectId,other)
    assert.equal(lookup('x', '').projectId,'__none')
  }
})
test('an unavailable environment preserves membership, does not claim unrelated sessions, and recovers', () => {
  let missing=true
  const registry = {
    list: () => [{id:'orphan',title:'',sessionIds:['a'],defaultEnvironmentId:'a'},
      {id:'ok',title:'Live',sessionIds:[],defaultEnvironmentId:'b'}],
    environments: { mainDirectory(id: string) {
      if(id==='a' && missing) throw new Error('Unknown environment')
      return id==='a' ? other : base
    } },
  }
  const read=projectResolver(registry)
  assert.deepEqual(read('a',base),{projectId:'orphan',project:'orphan'})
  assert.equal(read('b',nested).projectId,'ok')
  assert.equal(read('x',other).projectId,other)
  missing=false
  assert.equal(projectResolver(registry)('x',other).projectId,'orphan')
})
test('a pathless workspace keeps an explicitly owned session even without an environment store', () => {
  const read=projectResolver({list:()=>[{id:'owned',title:'Name',sessionIds:['session']}]})
  assert.equal(read('session','').project,'Name')
  assert.equal(read('other',base).projectId,base)
})
