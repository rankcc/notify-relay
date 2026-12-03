import { param } from '../core/channels'
import type { Outbound } from '../core/deliver'
import { RateLimited, retryAfterMs } from '../core/http'
import { type Mailbox, parseMailboxes, recipients, refuseRecipients } from './mail'

const API = 'https://api.cloudflare.com/client/v4/accounts'
const BINDING = 'EMAIL'
// Neither way supplies a delay for a burst limit; one second is within what deliver waits
const RETRY_MS = 1000
const CODE = /^E_[A-Z_]+$/
// The API's error messages are fixed identifiers, such as email.recipient_plan_restricted
const IDENTIFIER = /^[a-z_.]+$/

// The part of the Workers send_email binding this uses
interface Sender {
    send(email: object): Promise<unknown>
}

interface Answer {
    success?: unknown
    errors?: { message?: unknown }[]
    result?: { delivered?: unknown; queued?: unknown; permanent_bounces?: unknown; suppressed_recipients?: unknown } | null
}

export const cfmail: Outbound = {
    type: 'cfmail',
    params: ['FROM', 'TO'],
    optional: ['ALLOW_TO', 'BINDING', 'ACCOUNT_ID', 'TOKEN'],
    binding: BINDING,
    recipients: refuseRecipients,
    missing(params, binding) {
        if (isSender(binding)) return []
        const api = ['ACCOUNT_ID', 'TOKEN'].filter((name) => params[name] === undefined)
        return api.length === 2 ? [`binding ${params.BINDING ?? BINDING} or ACCOUNT_ID and TOKEN`] : api
    },
    async send(message, params, { fetch, signal, channel, binding }) {
        const [from, ...more] = parseMailboxes(param(params, 'FROM'), 'FROM')
        if (from === undefined || more.length > 0) throw new Error('invalid FROM')
        const to = parseMailboxes(recipients(params, message.to?.[channel]), 'TO')
        const { title, text, rich } = message
        const content = { subject: title, text: text || title, ...(rich !== undefined && { html: rich }) }

        // The binding and the API name the address field of a named mailbox differently
        if (isSender(binding)) return viaBinding(binding, { from: named(from, 'email'), to: to.map((m) => named(m, 'email')), ...content })
        const response = await fetch(`${API}/${encodeURIComponent(param(params, 'ACCOUNT_ID'))}/email/sending/send`, {
            method: 'POST',
            headers: { authorization: `Bearer ${param(params, 'TOKEN')}`, 'content-type': 'application/json' },
            body: JSON.stringify({ from: named(from, 'address'), to: to.map((m) => named(m, 'address')), ...content }),
            signal,
        })
        return answered(response)
    },
}

function isSender(binding: object | undefined): binding is Sender {
    return typeof (binding as Partial<Sender> | undefined)?.send === 'function'
}

function named({ name, address }: Mailbox, field: 'email' | 'address'): string | Record<string, string> {
    return name === '' ? address : { [field]: address, name }
}

async function viaBinding(binding: Sender, email: object): Promise<void> {
    try {
        await binding.send(email)
    } catch (error) {
        const code = (error as { code?: unknown } | null)?.code
        if (code === 'E_RATE_LIMIT_EXCEEDED') throw new RateLimited(RETRY_MS)
        // The text may quote addresses; the code is enough
        throw new Error(typeof code === 'string' && CODE.test(code) ? code : 'binding refused the message')
    }
}

async function answered(response: Response): Promise<void> {
    if (response.status === 429) {
        throw new RateLimited(response.headers.has('retry-after') ? retryAfterMs(response.headers.get('retry-after')) : RETRY_MS)
    }
    const answer = (await response.json().catch(() => undefined)) as Answer | undefined
    const reason = answer?.errors?.[0]?.message
    const identifier = typeof reason === 'string' && IDENTIFIER.test(reason) ? reason : undefined
    if (!response.ok) throw new Error(identifier ? `HTTP ${response.status} (${identifier})` : `HTTP ${response.status}`)
    if (answer?.success !== true) throw new Error(identifier ?? 'unexpected answer')

    // A 200 can still mean no recipient was reached
    const { delivered, queued, permanent_bounces: bounced, suppressed_recipients: suppressed } = answer.result ?? {}
    if (!Array.isArray(delivered) && !Array.isArray(queued)) return
    if (count(delivered) + count(queued) > 0) return
    throw new Error(count(bounced) > 0 ? 'permanently bounced' : count(suppressed) > 0 ? 'recipient suppressed' : 'not delivered')
}

function count(list: unknown): number {
    return Array.isArray(list) ? list.length : 0
}
