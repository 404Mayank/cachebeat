// The plugin's entry: wires the hooks of each module. The modules hold the logic; docs/ARCHITECTURE.md maps them.
import type { Register } from 'claude-code'
import { commandHooks } from './commands'
import { guardHooks } from './guard'
import { lifecycleHooks } from './lifecycle'
import { paneHooks } from './paneController'
import { renderHooks } from './render'
import { toolHooks } from './toolHandlers'

export const register: Register = on => {
  lifecycleHooks(on)
  guardHooks(on)
  commandHooks(on)
  toolHooks(on)
  renderHooks(on)
  paneHooks(on)
}
