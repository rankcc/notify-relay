import type { Outbound } from './deliver'

const TYPE_KEY = /^CHANNEL_(.+)_TYPE$/

export interface Channel {
    name: string
    type: string
    adapter?: Outbound
    params: Record<string, string>
    binding?: object
    missing: string[]
}

export function resolveChannels(env: object, adapters: Record<string, Outbound>): Map<string, Channel> {
    const values = env as Record<string, unknown>
    const channels = new Map<string, Channel>()
    for (const [key, type] of Object.entries(values)) {
        const id = TYPE_KEY.exec(key)?.[1]
        if (id === undefined || typeof type !== 'string') continue
        const name = id.toLowerCase().replaceAll('_', '-')
        // Reject inherited names such as toString.
        const adapter = Object.hasOwn(adapters, type) ? adapters[type] : undefined
        const params: Record<string, string> = {}
        const missing: string[] = []
        const read = (param: string) => {
            const value = values[`CHANNEL_${id}_${param}`]
            if (typeof value === 'string' && value !== '') params[param] = value
            return param in params
        }
        for (const param of adapter?.params ?? []) if (!read(param)) missing.push(param)
        for (const param of adapter?.optional ?? []) read(param)
        const binding = adapter?.binding === undefined ? undefined : lookup(values, params.BINDING ?? adapter.binding)
        if (adapter?.missing) missing.push(...adapter.missing(params, binding))
        channels.set(name, adapter ? { name, type, adapter, params, ...(binding && { binding }), missing } : { name, type, params, missing })
    }
    return channels
}

// A platform binding is an object; settings that are strings, as all are on Node, never are one.
function lookup(values: Record<string, unknown>, name: string): object | undefined {
    const value = Object.hasOwn(values, name) ? values[name] : undefined
    return (typeof value === 'object' || typeof value === 'function') && value !== null ? value : undefined
}

export function param(params: Record<string, string>, name: string): string {
    const value = params[name]
    if (value === undefined) throw new Error(`missing ${name}`)
    return value
}
