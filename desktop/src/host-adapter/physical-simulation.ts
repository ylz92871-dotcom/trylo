import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { ServicesClient } from '../services-host/services-client'

// The app owns the existing host. This scoped subscription can be stopped
// without stopping its process or rejecting requests from other windows.
export function createSimulationClient() {
  return new ServicesClient({
    invoke: (cmd, args) => invoke(cmd, args),
    listen: (event, handler) => listen(event, handler),
  })
}
