// Closed grammar. Captures become typed arguments, never tq source code.
const slots = {
  employee: /emp-[0-9]{3}/,
  department: /[\p{L}][\p{L}-]*/,
  team: /[\p{L}][\p{L}-]*/,
  job: /J[0-9]+/,
  state: /(?:pending|in_progress|blocked|completed|cancelled)/,
  priority: /(?:high|medium|low)/,
  taskID: /[a-zA-Z0-9_-]{1,128}/,
}
for (const key of ['minimum', 'years', 'minutes', 'sequence']) slots[key] = /(?:0|[1-9]\d*)/

const definitions = [
  ['employees', 'count', 'number', 'How many employee records are present?', 'Quantos funcionários existem?'],
  ['employees', 'name', 'string', 'What is the name of employee $employee?', 'Qual é o nome do funcionário $employee?'],
  ['employees', 'salary', 'number', 'What is the salary of employee $employee?', 'Qual é o salário do funcionário $employee?'],
  ['employees', 'department', 'number', 'How many employees work in $department?', 'Quantos funcionários trabalham em $department?'],
  ['employees', 'active', 'number', 'How many employees are active?', 'Quantos funcionários estão ativos?'],
  ['employees', 'average', 'number', 'What is the average employee salary, rounded to two decimal places?', 'Qual é o salário médio dos funcionários, arredondado a duas casas decimais?'],
  ['employees', 'earners', 'number', 'How many active employees have salary at least $minimum?', 'Quantos funcionários ativos ganham pelo menos $minimum?'],
  ['employees', 'experience', 'number', 'How many $department employees have more than $years years of experience?', 'Quantos funcionários de $department têm mais de $years anos de experiência?'],
  ['employees', 'fields', ['string'], 'List the employee field names in order.', 'Liste os campos dos funcionários na ordem original.'],
  ['tools', 'lookup', 'string', 'What is the state of $job?', 'Qual é o estado de $job?'],
  ['tools', 'filter', ['string'], 'List open job IDs with minutes strictly above $minutes, in input order.', 'Liste os IDs dos trabalhos abertos com mais de $minutes minutos na ordem de entrada.'],
  ['tools', 'join', 'string', 'Which team name owns job $job?', 'Qual é o nome da equipe responsável por $job?'],
  ['tools', 'sum', 'number', 'Sum minutes for open jobs owned by $team.', 'Some os minutos dos trabalhos abertos da equipe $team.'],
  ['arguments', 'selection', { ticket: 'string', assignee: 'string', options: { dryRun: 'boolean', limit: 'number' } }, 'Return only the selection object, preserving all fields and types.', 'Retorne o objeto selection preservando campos e tipos.'],
  ['arguments', 'projection', { ticket: 'string', dryRun: 'boolean' }, 'Return an object with ticket and dryRun from selection. Keep their original types.', 'Retorne ticket e dryRun de selection preservando os tipos.'],
  ['history', 'resume', ['string'], 'List all event names after seq $sequence, in arrival order.', 'Liste os eventos após a sequência $sequence na ordem de chegada.'],
  ['history', 'last', 'string', 'What was the last event for $job?', 'Qual foi o último evento de $job?'],
]

function pattern(template) {
  const body = template.replace(/[?.]$/, '').split(/(\$\w+)/).map(part => {
    if (!part.startsWith('$')) return part.replace(/[.*+?^$()|{}[\]\\]/g, '\\$&')
    const key = part.slice(1)
    return '(?<' + key + '>' + slots[key].source + ')'
  }).join('')
  return new RegExp('^' + body + '[?.]?$', 'iu')
}

export const intents = definitions.map(([group, id, output, template, pt]) => ({
  group, id, output, template, pt, patterns: [pattern(template), pattern(pt)],
}))

// Internal, canonical questions emitted by the Redcode tool. Keep the D13
// workload inventory separate so its original checks and hashes stay stable.
export const taskIntents = [
  ['count', 'number', 'Count session tasks'],
  ['count_status', 'number', 'Count session tasks with status $state'],
  ['count_priority', 'number', 'Count session tasks with priority $priority'],
  ['ids_status', ['string'], 'List session task IDs with status $state'],
  ['ids_priority', ['string'], 'List session task IDs with priority $priority'],
  ['status', 'string', 'Get session task status for $taskID'],
  ['priority', 'string', 'Get session task priority for $taskID'],
  ['ids', ['string'], 'List all session task IDs'],
  ['ids_task', ['string'], 'List session task IDs matching $taskID'],
  ['ids_status_priority', ['string'], 'List session task IDs with status $state and priority $priority'],
  ['count_status_priority', 'number', 'Count session tasks with status $state and priority $priority'],
].map(([id, output, template]) => ({
  group: 'redcode-tasks', id, output, template, patterns: [pattern(template)],
}))
const registered = [...intents, ...taskIntents]

export function identify(question) {
  if (typeof question !== 'string' || question.length > 512) return null
  const text = question.normalize('NFC').trim().replace(/\s+/g, ' ')
  for (const { patterns, ...intent } of registered) {
    for (const re of patterns) {
      const match = re.exec(text)
      if (!match) continue
      const args = {}
      for (const [key, value] of Object.entries(match.groups ?? {})) {
        if (key !== 'taskID' && /^\d+$/.test(value)) {
          if (!Number.isSafeInteger(Number(value))) return null
          args[key] = Number(value)
        }
        else args[key] = value
      }
      return { ...intent, args }
    }
  }
  return null
}
