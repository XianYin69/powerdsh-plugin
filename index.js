/** PowerDSH host entry. All behaviour lives in host/. */
import { wire } from './host/surface.js'

export const name = 'powerdsh'

export function apply(ctx, config) {
  wire(ctx, config ?? {})
}
