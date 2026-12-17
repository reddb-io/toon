// 4.4's fixture suite imports a private async consumer. Feed the actual
// RedDB event stream into the public builder, including any iterator errors.
import { buildValueFromEvents } from '../../packages/toon/src/index.ts'

export { buildValueFromEvents }

export async function buildValueFromEventsAsync(events) {
  return buildValueFromEvents(await Array.fromAsync(events))
}
