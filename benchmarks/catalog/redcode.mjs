import { encode } from '../../packages/toon/dist/index.js'
import { QueryCatalog } from './catalog.mjs'
import { prepare, hash } from './engine.mjs'
import { taskIntents } from './intents.mjs'

// Reviewed templates only. An agent supplies an operation and typed value,
// never a filter, a filename, or a command.
export const filters = {
  count: '.tasks | length',
  count_status: '[.tasks[] | select(.status == $state)] | length',
  count_priority: '[.tasks[] | select(.priority == $priority)] | length',
  ids_status: '[.tasks[] | select(.status == $state) | .id]',
  ids_priority: '[.tasks[] | select(.priority == $priority) | .id]',
  status: '.tasks[] | select(.id == $taskID) | .status',
  priority: '.tasks[] | select(.id == $taskID) | .priority',
  ids: '[.tasks[] | .id]',
  ids_task: '[.tasks[] | select(.id == $taskID) | .id]',
  ids_status_priority: '[.tasks[] | select(.status == $state) | select(.priority == $priority) | .id]',
  count_status_priority: '[.tasks[] | select(.status == $state) | select(.priority == $priority)] | length',
}

const examples = [
  {
    tasks: [
      { id: '007', status: 'blocked', priority: 'low' },
      { id: 'task_2', status: 'pending', priority: 'high' },
      { id: 'task_3', status: 'blocked', priority: 'high' },
    ],
    args: { taskID: '007', state: 'blocked', priority: 'high' },
    expected: {
      count: 3, count_status: 2, count_priority: 2, ids_status: ['007', 'task_3'],
      ids_priority: ['task_2', 'task_3'], status: 'blocked', priority: 'low',
      ids: ['007', 'task_2', 'task_3'], ids_task: ['007'],
      ids_status_priority: ['task_3'], count_status_priority: 1,
    },
  },
  {
    // Keep both earlier bindings ("blocked" and "high") present as distractors.
    // Freezing either one must change the count and the intersection.
    tasks: [
      { id: 't-b', status: 'blocked', priority: 'medium' },
      { id: 't-a', status: 'in_progress', priority: 'high' },
      { id: 't-c', status: 'blocked', priority: 'high' },
      { id: 't-d', status: 'completed', priority: 'high' },
    ],
    args: { taskID: 't-a', state: 'in_progress', priority: 'medium' },
    expected: {
      count: 4, count_status: 1, count_priority: 1, ids_status: ['t-a'],
      ids_priority: ['t-b'], status: 'in_progress', priority: 'high',
      ids: ['t-b', 't-a', 't-c', 't-d'], ids_task: ['t-a'],
      ids_status_priority: [], count_status_priority: 0,
    },
  },
]

export function contracts() {
  return Object.fromEntries(taskIntents.map(intent => {
    const tests = examples.map(({ tasks, args, expected }, i) => ({
      question: intent.template.replace(/\$(\w+)/g, (_, name) => args[name]),
      format: i ? 'toon' : 'json',
      wire: i ? encode({ tasks }, { profile: 'canonical' }) : JSON.stringify({ tasks }),
      expected: expected[intent.id],
    }))
    return [hash(prepare(tests[0]).prompt), tests]
  }))
}

// One instance per location. Default to in-memory state. An embedder can pass
// a distinct trusted snapshot file per location for single-writer persistence.
export function taskCatalog({ exe, file, mode } = {}) {
  const catalog = new QueryCatalog({ fixtures: contracts(), exe, file, mode, revision: hash(filters) })
  return {
    close: () => catalog.close(),
    execute(input) {
      return catalog.execute(input, () => filters[prepare(input).id])
    },
  }
}
