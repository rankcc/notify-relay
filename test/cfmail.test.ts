import { describe, expect, it } from 'vitest'
import type { SendContext } from '../src/core/deliver'
import { RateLimited } from '../src/core/http'
import type { Message } from '../src/core/message'
import { cfmail } from '../src/outbound/cfmail'

const ACCOUNT_ID = '0123456789abcdef0123456789abcdef'
const SEND_URL = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/email/sending/send`
const api = { FROM: 'Relay <relay@example.com>', TO: 'you@example.com', ACCOUNT_ID, TOKEN: 'cf-email-token' }
const bound = { FROM: 'Relay <relay@example.com>', TO: 'you@example.com' }

const message: Message = { source: 'ci', title: '部署失败 deploy failed', text: 'see the run', level: 'high', url: 'https://example.com/run' }

const accepted = (result: object = { delivered: ['you@example.com'], permanent_bounces: [], queued: [], suppressed_recipients: [] }) =>
    Response.json({ success: true, errors: [], messages: [], result })
const refused = (status: number, code: number, text: string) =>
    Response.json({ success: false, errors: [{ code, message: text }], messages: [], result: null }, { status })

function fake(answer: Response = accepted()) {
    const requests: Request[] = []
    const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        requests.push(request)
        return answer.clone()
    }
    const connect = (): never => {
        throw new Error('cfmail does not connect')
    }
    const ctx: SendContext = { fetch, connect, now: () => 0, signal: new AbortController().signal, channel: 'mail' }
    return { requests, ctx }
}

// Stands in for the send_email binding; throws the error it is given, as the binding throws its own
function binding(error?: unknown) {
    const sent: unknown[] = []
    return {
        sent,
        binding: {
            async send(email: unknown) {
                sent.push(email)
                if (error !== undefined) throw error
                return { messageId: '<id@example.com>' }
            },
        },
    }
}

const coded = (code: string, text = `${code}: refused for you@example.com`) => Object.assign(new Error(text), { code })

describe('cfmail', () => {
    it('declares its parameters and the binding it looks for by default', () => {
        expect(cfmail.type).toBe('cfmail')
        expect([...cfmail.params]).toEqual(['FROM', 'TO'])
        expect([...(cfmail.optional ?? [])]).toEqual(['ALLOW_TO', 'BINDING', 'ACCOUNT_ID', 'TOKEN'])
        expect(cfmail.binding).toBe('EMAIL')
    })

    describe('is ready', () => {
        it('with a binding and no token', () => {
            expect(cfmail.missing!(bound, binding().binding)).toEqual([])
        })

        it('without a binding, given an account and a token', () => {
            expect(cfmail.missing!(api, undefined)).toEqual([])
        })

        it('with neither, naming both ways', () => {
            expect(cfmail.missing!(bound, undefined)).toEqual(['binding EMAIL or ACCOUNT_ID and TOKEN'])
            expect(cfmail.missing!({ ...bound, BINDING: 'MAILER' }, undefined)).toEqual(['binding MAILER or ACCOUNT_ID and TOKEN'])
        })

        it('without a binding, naming the half of the API settings that is missing', () => {
            expect(cfmail.missing!({ ...bound, ACCOUNT_ID }, undefined)).toEqual(['TOKEN'])
            expect(cfmail.missing!({ ...bound, TOKEN: 'cf-email-token' }, undefined)).toEqual(['ACCOUNT_ID'])
        })

        it('only with a binding that can send', () => {
            expect(cfmail.missing!(bound, {})).toEqual(['binding EMAIL or ACCOUNT_ID and TOKEN'])
        })
    })

    describe('through the binding', () => {
        it('sends title as the subject and text as the body, without calling the API', async () => {
            const { sent, binding: email } = binding()
            const { requests, ctx } = fake()
            await cfmail.send(message, { ...bound, ACCOUNT_ID, TOKEN: 'cf-email-token' }, { ...ctx, binding: email })

            expect(requests).toEqual([])
            expect(sent).toEqual([
                {
                    from: { email: 'relay@example.com', name: 'Relay' },
                    to: ['you@example.com'],
                    subject: '部署失败 deploy failed',
                    text: 'see the run',
                },
            ])
        })

        it('adds rich as the HTML alternative and falls back to the title for the text', async () => {
            const { sent, binding: email } = binding()
            const { ctx } = fake()
            await cfmail.send({ source: 's', title: 'only a title', rich: '<p>hi</p>', level: 'low' }, bound, { ...ctx, binding: email })
            expect(sent).toEqual([
                { from: { email: 'relay@example.com', name: 'Relay' }, to: ['you@example.com'], subject: 'only a title', text: 'only a title', html: '<p>hi</p>' },
            ])
        })

        it('sends to every configured recipient, with names where given, and from a bare address', async () => {
            const { sent, binding: email } = binding()
            const { ctx } = fake()
            await cfmail.send(message, { FROM: 'relay@example.com', TO: 'you@example.com, "Doe, Jane" <jane@example.com>' }, { ...ctx, binding: email })
            expect(sent[0]).toMatchObject({ from: 'relay@example.com', to: ['you@example.com', { email: 'jane@example.com', name: 'Doe, Jane' }] })
        })

        it('sends to the recipients a message names, when ALLOW_TO admits them', async () => {
            const { sent, binding: email } = binding()
            const { ctx } = fake()
            const named = { ...message, to: { mail: 'Ops <ops@example.com>' } }
            await cfmail.send(named, { ...bound, ALLOW_TO: '*@example.com' }, { ...ctx, binding: email })
            expect(sent[0]).toMatchObject({ to: [{ email: 'ops@example.com', name: 'Ops' }] })
            await expect(cfmail.send(named, bound, { ...ctx, binding: email })).rejects.toThrow('custom recipients not enabled')
        })

        it('refuses a FROM that is not exactly one address', async () => {
            const { sent, binding: email } = binding()
            const { ctx } = fake()
            for (const FROM of ['a@example.com, b@example.com', 'not an address']) {
                await expect(cfmail.send(message, { ...bound, FROM }, { ...ctx, binding: email })).rejects.toThrow('invalid FROM')
            }
            expect(sent).toEqual([])
        })

        it('asks to retry shortly when the binding is rate limited', async () => {
            const { ctx } = fake()
            const error = await cfmail.send(message, bound, { ...ctx, binding: binding(coded('E_RATE_LIMIT_EXCEEDED')).binding }).catch((e: unknown) => e)
            expect(error).toBeInstanceOf(RateLimited)
            expect((error as RateLimited).retryAfterMs).toBe(1000)
        })

        const codes = ['E_DAILY_LIMIT_EXCEEDED', 'E_RECIPIENT_PLAN_RESTRICTED', 'E_SENDER_DOMAIN_NOT_AVAILABLE']
        it.each(codes)('fails with the code alone for %s, leaving out the text', async (code) => {
            const { ctx } = fake()
            const error = await cfmail.send(message, bound, { ...ctx, binding: binding(coded(code)).binding }).catch((e: unknown) => e)
            expect(error).not.toBeInstanceOf(RateLimited)
            expect((error as Error).message).toBe(code)
        })

        it('fails without the text of an error that has no code', async () => {
            const { ctx } = fake()
            for (const thrown of [new TypeError('bad message for you@example.com'), coded('not a code'), 'thrown string']) {
                const error = await cfmail.send(message, bound, { ...ctx, binding: binding(thrown).binding }).catch((e: unknown) => e)
                expect((error as Error).message).toBe('binding refused the message')
            }
        })
    })

    describe('through the API', () => {
        it('posts to the account with the token, as JSON', async () => {
            const { requests, ctx } = fake()
            await cfmail.send(message, api, ctx)

            expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([`POST ${SEND_URL}`])
            expect(requests[0]!.headers.get('authorization')).toBe('Bearer cf-email-token')
            expect(requests[0]!.headers.get('content-type')).toBe('application/json')
            expect(await requests[0]!.json()).toEqual({
                from: { address: 'relay@example.com', name: 'Relay' },
                to: ['you@example.com'],
                subject: '部署失败 deploy failed',
                text: 'see the run',
            })
        })

        it('writes names the way the API takes them, and adds rich as HTML', async () => {
            const { requests, ctx } = fake()
            const params = { ...api, FROM: 'relay@example.com', TO: 'Jane <jane@example.com>' }
            await cfmail.send({ ...message, rich: '<p>hi</p>' }, params, ctx)
            expect(await requests[0]!.json()).toMatchObject({ from: 'relay@example.com', to: [{ address: 'jane@example.com', name: 'Jane' }], html: '<p>hi</p>' })
        })

        it('keeps the account ID inside its path segment', async () => {
            const { requests, ctx } = fake()
            await cfmail.send(message, { ...api, ACCOUNT_ID: '../zones/x' }, ctx)
            expect(requests[0]!.url).toBe('https://api.cloudflare.com/client/v4/accounts/..%2Fzones%2Fx/email/sending/send')
        })

        it('is delivered when a recipient is delivered or queued', async () => {
            for (const result of [
                { delivered: ['you@example.com'], queued: [] },
                { delivered: [], queued: ['you@example.com'] },
                { delivered: ['you@example.com'], permanent_bounces: ['jane@example.com'] },
            ]) {
                const { ctx } = fake(accepted(result))
                await expect(cfmail.send(message, api, ctx)).resolves.toBeUndefined()
            }
        })

        it('trusts success when the answer does not list recipients', async () => {
            const { ctx } = fake(Response.json({ success: true, errors: [], messages: [], result: { message_id: '<id@example.com>' } }))
            await expect(cfmail.send(message, api, ctx)).resolves.toBeUndefined()
        })

        it('fails when no recipient was reached, despite success', async () => {
            for (const [result, reason] of [
                [{ delivered: [], queued: [], permanent_bounces: ['you@example.com'], suppressed_recipients: [] }, 'permanently bounced'],
                [{ delivered: [], queued: [], permanent_bounces: [], suppressed_recipients: ['you@example.com'] }, 'recipient suppressed'],
                [{ delivered: [], queued: [] }, 'not delivered'],
            ] as const) {
                const { ctx } = fake(accepted(result))
                await expect(cfmail.send(message, api, ctx)).rejects.toThrow(new Error(reason))
            }
        })

        it('fails with the status and the error identifier the API gives', async () => {
            const { ctx } = fake(refused(403, 10208, 'email.recipient_plan_restricted'))
            await expect(cfmail.send(message, api, ctx)).rejects.toThrow(new Error('HTTP 403 (email.recipient_plan_restricted)'))
        })

        it('leaves out error text that is not an identifier, and bodies that are not JSON', async () => {
            for (const answer of [refused(400, 10001, 'invalid recipient you@example.com'), new Response('<html>bad gateway</html>', { status: 502 })]) {
                const { ctx } = fake(answer)
                await expect(cfmail.send(message, api, ctx)).rejects.toThrow(new Error(`HTTP ${answer.status}`))
            }
        })

        it('fails a 200 that does not report success', async () => {
            const { ctx } = fake(Response.json({ success: false, errors: [{ code: 10002, message: 'internal_server' }] }))
            await expect(cfmail.send(message, api, ctx)).rejects.toThrow(new Error('internal_server'))
            const { ctx: other } = fake(new Response('ok'))
            await expect(cfmail.send(message, api, other)).rejects.toThrow(new Error('unexpected answer'))
        })

        it('asks to retry after Retry-After when rate limited, or shortly without one', async () => {
            for (const [headers, wait] of [[{ 'retry-after': '30' }, 30_000], [{}, 1000]] as const) {
                const { ctx } = fake(Response.json({ success: false, errors: [{ code: 10004, message: 'email.throttled' }] }, { status: 429, headers }))
                const error = await cfmail.send(message, api, ctx).catch((e: unknown) => e)
                expect(error).toBeInstanceOf(RateLimited)
                expect((error as RateLimited).retryAfterMs).toBe(wait)
            }
        })
    })
})
