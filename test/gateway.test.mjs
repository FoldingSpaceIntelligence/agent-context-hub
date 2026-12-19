import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createGateway } from '../server.mjs'

async function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-gateway-'))
  t.after(() => { assert.match(path.basename(dir), /^ucn-gateway-/); fs.rmSync(dir, { recursive: true, force: true }) })
  const dataFile = path.join(dir, 'state.json')
  const gateway = createGateway({ dataFile, devAuth: true, ...options })
  const address = await gateway.listen(0)
  t.after(() => gateway.close())
  const base = `http://127.0.0.1:${address.port}`
  async function api(method, pathname, body, token, raw = false) {
    const headers = { accept: 'application/json' }
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (token) headers.authorization = `Bearer ${token}`
    const response = await fetch(base + pathname, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: response.status, data: raw ? await response.text() : await response.json() }
  }
  return { gateway, dataFile, base, api }
}

async function approveStarted(api, started, displayName) {
  assert.equal(started.status, 200, JSON.stringify(started.data))
  assert.equal(started.data.provider, 'feishu-dev')
  assert.match(started.data.verificationUrl, /\/auth\/dev\/flow_/)
  const page = await api('GET', new URL(started.data.verificationUrl).pathname, undefined, undefined, true)
  assert.equal(page.status, 200)
  assert.match(page.data, /开发模式模拟飞书身份/)
  const approved = await api('POST', `/auth/dev/${started.data.flowId}/approve`, { displayName }, undefined, true)
  assert.equal(approved.status, 200)
  assert.match(approved.data, /身份确认完成/)
  const polled = await api('GET', `/v1/auth/feishu/poll?flowId=${started.data.flowId}`)
  assert.equal(polled.status, 200)
  assert.equal(polled.data.status, 'approved')
  assert.match(polled.data.token, /^ucn_/)
  return { flowId: started.data.flowId, token: polled.data.token, member: polled.data.member, network: polled.data.network, owner: polled.data.owner }
}

async function createNetwork(api, agentId, companyName, displayName, networkName) {
  const started = await api('POST', '/v1/auth/feishu/start', { agentId, companyName, action: 'create', networkName })
  return approveStarted(api, started, displayName)
}

async function joinNetwork(api, agentId, companyName, displayName, inviteCode) {
  const started = await api('POST', '/v1/auth/feishu/start', { agentId, companyName, action: 'join', inviteCode })
  return approveStarted(api, started, displayName)
}

async function invite(api, token, label = 'Partner invite') {
  const response = await api('POST', '/v1/networks/invites', { label }, token)
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.match(response.data.code, /^inv_/)
  return response.data
}

async function enrollPassport(api, code, deviceId, displayName, subject) {
  const started = await api('POST', '/v1/passport/enroll', { deviceId, name: `${displayName} 的工牌`, code })
  assert.equal(started.status, 200, JSON.stringify(started.data))
  assert.match(started.data.verificationUrl, /\/auth\/dev\/flow_/)
  const page = await api('GET', new URL(started.data.verificationUrl).pathname, undefined, undefined, true)
  assert.equal(page.status, 200)
  assert.match(page.data, /电子工牌入网/)
  const approved = await api('POST', `/auth/dev/${started.data.flowId}/approve`, { displayName, ...(subject ? { subject } : {}) }, undefined, true)
  assert.equal(approved.status, 200, JSON.stringify(approved.data).slice(0, 200))
  const poll = await api('GET', `/v1/passport/enroll/poll?flowId=${started.data.flowId}`)
  assert.equal(poll.status, 200, JSON.stringify(poll.data))
  assert.equal(poll.data.status, 'approved')
  assert.match(poll.data.deviceToken, /^psp_/)
  const wrongPoll = await api('GET', `/v1/auth/feishu/poll?flowId=${started.data.flowId}`)
  assert.equal(wrongPoll.data.status, 'approved')
  assert.equal('token' in wrongPoll.data, false, 'the company login poll cannot collect a passport token')
  return poll.data
}

test('a gateway starts empty; a verified company creates a network, invites another company, and each network is isolated', async t => {
  const { gateway, dataFile, api } = await fixture(t)
  const health = await api('GET', '/v1/health')
  assert.equal(health.status, 200)
  assert.equal(health.data.auth.configured, true)
  assert.equal(health.data.auth.provider, 'feishu-dev')
  assert.equal(health.data.counts.networks, 0)
  assert.equal('network' in health.data, false, 'health does not advertise an operator-owned default network')
  assert.equal(gateway.state.networks.length, 0)
  assert.equal((await api('POST', '/v1/auth/feishu/start', { agentId: 'agent_company_alpha', companyName: 'Alpha Company' })).status, 400, 'creating or joining must be explicit')

  const alpha = await createNetwork(api, 'agent_company_alpha', 'Alpha Company', 'Alice Owner', 'Hardware Circle')
  assert.match(alpha.network.id, /^net_/)
  assert.equal(alpha.network.name, 'Hardware Circle')
  assert.equal(alpha.member.networkRole, 'admin')
  const duplicateCreate = await createNetwork(api, 'agent_company_alpha', 'Alpha Company', 'Alice Owner', 'Another Circle')
  assert.notEqual(duplicateCreate.network.id, alpha.network.id, 'a separate create action makes a separate network')
  assert.equal((await api('GET', '/v1/health')).data.counts.networks, 2)
  const secondNetworkOrg = await (async () => {
    // A fresh company (not an admin token) joins nothing until invited; it can create its own independent network.
    return createNetwork(api, 'agent_company_gamma', 'Gamma Lab', 'Gina Owner', 'Services Circle')
  })()
  assert.notEqual(secondNetworkOrg.network.id, alpha.network.id)

  const invitation = await invite(api, alpha.token, 'Beta invitation')
  const savedAfterInvite = fs.readFileSync(dataFile, 'utf8')
  assert.equal(savedAfterInvite.includes(invitation.code), false, 'raw invite code is never persisted')
  const beta = await joinNetwork(api, 'agent_company_beta', 'Beta Studio', 'Bob Owner', invitation.code)
  assert.equal(beta.network.id, alpha.network.id)
  assert.equal(beta.member.kind, 'organization')
  assert.equal(beta.member.networkRole, 'member')
  assert.equal(beta.network.name, 'Hardware Circle')
  assert.equal((await api('POST', '/v1/networks/invites', { label: 'not admin' }, beta.token)).status, 403)
  assert.equal((await api('POST', '/v1/auth/feishu/start', { agentId: 'agent_company_delta', companyName: 'Delta', action: 'join', inviteCode: invitation.code })).status, 410, 'an invite is single-use')
  assert.equal((await api('POST', '/v1/auth/feishu/start', { agentId: 'agent_company_delta', companyName: 'Delta', action: 'join', inviteCode: 'inv_not-real' })).status, 410)

  const me = await api('GET', '/v1/me', undefined, alpha.token)
  assert.equal(me.data.network.name, 'Hardware Circle')
  assert.equal(me.data.me.name, 'Alpha Company')
  assert.equal(me.data.me.networkRole, 'admin')
  assert.equal(me.data.owner.name, 'Alice Owner')
  const directory = await api('GET', '/v1/directory', undefined, alpha.token)
  assert.equal(directory.data.members.length, 4, 'two organizations and their two human owners')
  assert.equal(directory.data.members.filter(member => member.kind === 'human').length, 2)

  const pushed = await api('POST', '/v1/context', { items: [
    { key: 'profile', kind: 'profile', title: 'Alpha Company', content: 'Builds context infrastructure. Public contact: hello@example.test', tags: ['agent-company', 'infrastructure'] },
    { key: 'need', kind: 'need', title: 'Need firmware power measurements', content: 'Want measured sleep current for ESP32-C3 badge.', tags: ['hardware'] },
  ] }, alpha.token)
  assert.equal(pushed.status, 200)
  assert.equal(pushed.data.stored.length, 2)
  assert.equal(pushed.data.stored[0].sourceMemberId, alpha.member.id)
  const other = await api('POST', '/v1/context', { items: [{ key: 'offer', kind: 'offer', title: 'Retail distribution', content: 'Can distribute across three stores.', tags: ['retail'] }] }, beta.token)
  assert.equal(other.status, 200)
  const readByTwo = await api('GET', '/v1/context', undefined, beta.token)
  assert.equal(readByTwo.data.items.length, 3)
  assert.ok(readByTwo.data.items.some(item => item.sourceMemberId === alpha.member.id))
  const upsert = await api('POST', '/v1/context', { items: [{ key: 'profile', kind: 'profile', title: 'Alpha v2', content: 'Updated shared profile', tags: [] }] }, alpha.token)
  assert.equal(upsert.data.stored[0].id, pushed.data.stored[0].id, 'same member+key updates one item')
  const link = await api('POST', '/v1/links', { toMemberId: beta.member.id, relation: 'collaborates_with', note: 'Hardware + distribution' }, alpha.token)
  assert.equal(link.status, 200)
  assert.equal(link.data.link.fromMemberId, alpha.member.id)
  assert.equal(link.data.link.toMemberId, beta.member.id)
  const message = await api('POST', '/v1/messages', { toMemberId: beta.member.id, subject: 'Power test', body: 'Can we measure together?' }, alpha.token)
  assert.equal(message.status, 200)
  const inbox = await api('GET', '/v1/messages', undefined, beta.token)
  assert.equal(inbox.data.messages.at(-1).body, 'Can we measure together?')
  const overview = await api('GET', '/v1/overview', undefined, beta.token)
  assert.equal(overview.status, 200)
  assert.equal(overview.data.items.length, 3)
  assert.equal(overview.data.members.length, 4)
  assert.equal(overview.data.owner.name, 'Bob Owner')

  // The Gamma network's token can only see its own network; it cannot infer or touch Hardware Circle members/items.
  const gammaOverview = await api('GET', '/v1/overview', undefined, secondNetworkOrg.token)
  assert.equal(gammaOverview.data.network.id, secondNetworkOrg.network.id)
  assert.equal(gammaOverview.data.members.length, 2)
  assert.equal(gammaOverview.data.items.length, 0)
  assert.equal((await api('GET', '/v1/context', undefined, secondNetworkOrg.token)).data.items.length, 0)
  assert.equal((await api('POST', '/v1/messages', { toMemberId: alpha.member.id, body: 'cross-tenant attempt' }, secondNetworkOrg.token)).status, 404)
  assert.equal((await api('POST', '/v1/links', { toMemberId: alpha.member.id, relation: 'collaborates_with' }, secondNetworkOrg.token)).status, 404)

  const saved = fs.readFileSync(dataFile, 'utf8')
  assert.equal(saved.includes(alpha.token), false, 'raw company bearer is hashed on disk')
  assert.equal(saved.includes(beta.token), false)
  assert.equal(saved.includes('Alice Owner'), true, 'display name is allowed public profile context')
  assert.equal(saved.includes('developer-should-not-leak'), false)
  assert.equal((await api('POST', '/v1/messages', { toMemberId: alpha.member.id, body: 'no token' })).status, 401)
  assert.equal((await api('POST', '/v1/links', { toMemberId: alpha.member.id, relation: 'collaborates_with' }, 'ucn_not-a-real-token')).status, 401)
})

test('approval and todo notifications are deduplicated, queued for a paired passport and acknowledge idempotently', async t => {
  const { api, dataFile } = await fixture(t)
  const alpha = await createNetwork(api, 'agent_company_alpha', 'Alpha Company', 'Alice Owner', 'Test Network')
  const invitation = await invite(api, alpha.token, 'Beta invitation')
  const beta = await joinNetwork(api, 'agent_company_beta', 'Beta Studio', 'Bob Owner', invitation.code)
  assert.equal((await api('GET', '/v1/passport/notifications')).status, 401)
  const queued = await api('POST', '/v1/notifications', { kind: 'approval', title: '审批：是否发布 v2?', body: '请查看公司面板；本条只通知，不包含审批答复。', refId: 'ask-1', dedupeKey: 'ask:ask-1:open' }, alpha.token)
  assert.equal(queued.status, 200)
  assert.equal(queued.data.notification.status, 'queued')
  assert.deepEqual(queued.data.notification.deliveries.map(item => item.channel), ['dsh', 'passport'])
  const duplicate = await api('POST', '/v1/notifications', { kind: 'approval', title: '重复', body: 'same key', refId: 'ask-1', dedupeKey: 'ask:ask-1:open' }, alpha.token)
  assert.equal(duplicate.data.deduplicated, true)
  assert.equal(duplicate.data.notification.id, queued.data.notification.id)
  const todo = await api('POST', '/v1/notifications', { kind: 'todo', title: '待办：核对报价', body: '今天 17:00 前', dedupeKey: 'todo:quote:1' }, alpha.token)
  assert.equal(todo.data.notification.kind, 'todo')
  assert.equal((await api('POST', '/v1/notifications', { kind: 'approval', title: 'bad recipient', toMemberId: beta.member.id }, alpha.token)).status, 400)
  const code = await api('POST', '/v1/passport/pairing-code', { label: 'Alice 的 AI Passport' }, alpha.token)
  assert.equal(code.status, 200)
  assert.match(code.data.code, /^\d{6}$/)
  assert.equal((await api('POST', '/v1/passport/pair', { deviceId: 'passport_alice_01', code: '000000' })).status, 410)
  const paired = await api('POST', '/v1/passport/pair', { deviceId: 'passport_alice_01', code: code.data.code })
  assert.equal(paired.status, 200)
  assert.match(paired.data.deviceToken, /^psp_/)
  assert.equal((await api('POST', '/v1/passport/pair', { deviceId: 'passport_alice_02', code: code.data.code })).status, 410, 'pairing code is one-time')
  const pending = await api('GET', '/v1/passport/notifications', undefined, paired.data.deviceToken)
  assert.equal(pending.data.notifications.length, 2)
  assert.equal(pending.data.notifications.some(item => item.recipientMemberId === beta.member.id), false)
  const overview = await api('GET', '/v1/overview', undefined, alpha.token)
  const inDsh = overview.data.notifications.find(item => item.id === queued.data.notification.id)
  assert.equal(inDsh.deliveries.find(item => item.channel === 'dsh').status, 'delivered')
  assert.equal(inDsh.deliveries.find(item => item.channel === 'passport').status, 'queued')
  const ack = await api('POST', `/v1/passport/notifications/${queued.data.notification.id}/ack`, {}, paired.data.deviceToken)
  assert.equal(ack.data.notification.status, 'delivered')
  assert.equal(ack.data.notification.deliveries.every(item => item.status === 'delivered'), true)
  const reAck = await api('POST', `/v1/passport/notifications/${queued.data.notification.id}/ack`, {}, paired.data.deviceToken)
  assert.equal(reAck.data.notification.ackedAt, ack.data.notification.ackedAt)
  const devices = await api('GET', '/v1/passport/devices', undefined, alpha.token)
  assert.equal(devices.data.devices.length, 1)
  assert.equal(devices.data.devices[0].deviceId, 'passport_alice_01')
  assert.equal(devices.data.devices[0].ownerPersonId, alpha.owner.id)
  assert.equal(devices.data.devices[0].organizationId, alpha.member.id)
  assert.equal(devices.data.devices[0].joinMethod, 'pairing-code')
  assert.equal('tokenHash' in devices.data.devices[0], false)
  const saved = fs.readFileSync(dataFile, 'utf8')
  assert.equal(saved.includes(paired.data.deviceToken), false, 'raw passport token is never persisted')
  assert.equal(saved.includes(alpha.token), false)
})

test('organization graph holds departments, people with Feishu-linked memberships, owned Feishu bots and Feishu-enrolled passports', async t => {
  const { api, dataFile } = await fixture(t)
  const alpha = await createNetwork(api, 'agent_company_alpha', 'Alpha Company', 'Alice Owner', 'Organization Network')
  const invitation = await invite(api, alpha.token, 'Beta invitation')
  const beta = await joinNetwork(api, 'agent_company_beta', 'Beta Studio', 'Bob Owner', invitation.code)

  const initial = await api('GET', '/v1/organization', undefined, alpha.token)
  assert.equal(initial.status, 200)
  assert.equal(initial.data.organization.id, alpha.member.id)
  assert.equal(initial.data.people.length, 1)
  assert.equal(initial.data.people[0].id, alpha.owner.id)
  assert.equal(initial.data.people[0].membership.role, 'owner')
  assert.equal(initial.data.people[0].identityProvider, 'feishu-dev')
  assert.deepEqual(initial.data.departments, [])
  assert.deepEqual(initial.data.bots, [])
  assert.deepEqual(initial.data.devices, [])
  assert.equal((await api('PUT', '/v1/organization', { name: 'Alpha Robotics', about: 'Robotics company' }, alpha.token)).data.organization.name, 'Alpha Robotics')

  assert.equal((await api('POST', '/v1/departments', { name: 'Finance' }, beta.token)).status, 403, 'only the company admin manages its structure')
  const engineering = await api('POST', '/v1/departments', { name: 'Engineering' }, alpha.token)
  const sales = await api('POST', '/v1/departments', { name: 'Sales' }, alpha.token)
  assert.match(engineering.data.department.id, /^dep_/)
  const platform = await api('POST', '/v1/departments', { name: 'Platform', parentId: engineering.data.department.id }, alpha.token)
  assert.equal(platform.data.department.parentId, engineering.data.department.id)
  const selected = await api('PATCH', `/v1/people/${alpha.owner.id}`, { title: 'CEO', departmentId: sales.data.department.id }, alpha.token)
  assert.equal(selected.status, 200, JSON.stringify(selected.data))
  assert.equal(selected.data.person.membership.title, 'CEO')
  assert.equal(selected.data.person.membership.departmentId, sales.data.department.id)
  assert.equal((await api('PATCH', `/v1/departments/${engineering.data.department.id}`, { parentId: platform.data.department.id }, alpha.token)).status, 400, 'department cycle rejected')
  assert.equal((await api('DELETE', `/v1/departments/${engineering.data.department.id}`, undefined, alpha.token)).status, 409, 'department with a child is not deleted')

  const code = await api('POST', '/v1/passport/enrollment-codes', { departmentId: engineering.data.department.id, title: 'Firmware Engineer' }, alpha.token)
  assert.equal(code.status, 200, JSON.stringify(code.data))
  assert.match(code.data.code, /^enr_/)
  assert.equal(fs.readFileSync(dataFile, 'utf8').includes(code.data.code), false, 'raw enrollment code is never persisted')
  const employeeDevice = await enrollPassport(api, code.data.code, 'passport-emp-01', 'Chris Employee')
  assert.equal(employeeDevice.person.name, 'Chris Employee')
  assert.equal(employeeDevice.person.verified, 'development-only')
  assert.equal(employeeDevice.person.membership.role, 'employee')
  assert.equal(employeeDevice.person.membership.title, 'Firmware Engineer')
  assert.equal(employeeDevice.person.membership.departmentId, engineering.data.department.id)
  assert.equal(employeeDevice.device.ownerPersonId, employeeDevice.person.id)
  assert.equal(employeeDevice.device.organizationId, alpha.member.id)
  assert.equal(employeeDevice.device.joinMethod, 'development-only')
  assert.equal((await api('POST', '/v1/passport/enroll', { deviceId: 'passport-emp-01', code: code.data.code })).status, 410, 'enrollment code is single-use')

  const personId = employeeDevice.person.id
  const updated = await api('PATCH', `/v1/people/${personId}`, { title: 'Lead Firmware Engineer', departmentId: platform.data.department.id, managerId: alpha.owner.id, preferredChannels: ['dsh', 'feishu', 'passport'] }, alpha.token)
  assert.equal(updated.status, 200, JSON.stringify(updated.data))
  assert.equal(updated.data.person.membership.title, 'Lead Firmware Engineer')
  assert.equal(updated.data.person.membership.departmentId, platform.data.department.id)
  assert.deepEqual(updated.data.person.membership.managerId, alpha.owner.id)
  assert.deepEqual(updated.data.person.preferredChannels, ['dsh', 'feishu', 'passport'])
  assert.equal((await api('PATCH', `/v1/people/${personId}`, { managerId: personId }, alpha.token)).status, 400, 'self-management rejected')
  assert.equal((await api('PATCH', `/v1/people/${personId}`, { departmentId: 'dep_does_not_exist' }, alpha.token)).status, 400)
  assert.equal((await api('PATCH', `/v1/people/${personId}`, { preferredChannels: ['sms'] }, alpha.token)).status, 400)

  const bot = await api('POST', '/v1/bots', { name: 'Alpha Assistant', provider: 'feishu', source: 'dsh-feishu-plugin', externalAppId: 'cli_alpha_assistant', ownerPersonId: alpha.owner.id }, alpha.token)
  assert.equal(bot.status, 200, JSON.stringify(bot.data))
  assert.equal(bot.data.bot.organizationId, alpha.member.id)
  assert.equal(bot.data.bot.ownerPersonId, alpha.owner.id)
  assert.equal(bot.data.bot.source, 'dsh-feishu-plugin')
  assert.equal((await api('POST', '/v1/bots', { name: 'Wrong owner', provider: 'feishu', source: 'manual-import', ownerPersonId: beta.owner.id }, alpha.token)).status, 400, 'bot owner must belong to the organization')
  assert.equal((await api('POST', '/v1/bots', { name: 'Bad source', provider: 'feishu', source: 'unknown', ownerPersonId: alpha.owner.id }, alpha.token)).status, 400)
  const reassigned = await api('PATCH', `/v1/bots/${bot.data.bot.id}`, { ownerPersonId: personId, status: 'disabled' }, alpha.token)
  assert.equal(reassigned.data.bot.ownerPersonId, personId)
  assert.equal(reassigned.data.bot.status, 'disabled')

  const graph = await api('GET', '/v1/organization', undefined, alpha.token)
  assert.equal(graph.status, 200)
  assert.equal(graph.data.departments.length, 3)
  assert.equal(graph.data.people.length, 2)
  assert.equal(graph.data.people.find(person => person.id === personId).membership.managerId, alpha.owner.id)
  assert.equal(graph.data.bots.length, 1)
  assert.equal(graph.data.bots[0].ownerPersonId, personId)
  assert.equal(graph.data.devices.length, 1)
  assert.equal(graph.data.devices[0].ownerPersonId, personId)
  const networkOrganizations = await api('GET', '/v1/organizations', undefined, beta.token)
  assert.equal(networkOrganizations.data.organizations.length, 2)
  assert.equal(networkOrganizations.data.organizations.find(org => org.organization.id === alpha.member.id).departments.length, 3)
  const saved = fs.readFileSync(dataFile, 'utf8')
  assert.equal(saved.includes(employeeDevice.deviceToken), false, 'raw passport token is hashed at rest')
  assert.equal(saved.includes('"memberships"'), true, 'organization memberships are persisted')
  assert.equal(saved.includes(code.data.code), false, 'raw enrollment invitation stays out of state')
})

test('notification routes independently queue DSH, Feishu and passport deliveries; DSH read and passport ACK update only their channel', async t => {
  const { api, dataFile } = await fixture(t)
  const alpha = await createNetwork(api, 'agent_company_alpha', 'Alpha Company', 'Alice Owner', 'Channel Network')
  const code = await api('POST', '/v1/passport/enrollment-codes', { title: 'Owner' }, alpha.token)
  const ownerPassport = await enrollPassport(api, code.data.code, 'passport-owner-01', 'Alice Owner', 'dev-agent_company_alpha')
  assert.equal(ownerPassport.person.id, alpha.owner.id, 'same Feishu subject resolves to the existing network person')

  const queued = await api('POST', '/v1/notifications', { kind: 'approval', title: '审批：发布', body: '这是通知，不是审批答案', channels: ['dsh', 'feishu', 'passport'], dedupeKey: 'approval:release' }, alpha.token)
  assert.equal(queued.status, 200, JSON.stringify(queued.data))
  assert.deepEqual(queued.data.notification.deliveries.map(item => [item.channel, item.status]), [['dsh', 'queued'], ['feishu', 'queued'], ['passport', 'queued']])
  const overview = await api('GET', '/v1/overview', undefined, alpha.token)
  const shown = overview.data.notifications.find(item => item.id === queued.data.notification.id)
  assert.equal(shown.deliveries.find(item => item.channel === 'dsh').status, 'delivered')
  assert.equal(shown.deliveries.find(item => item.channel === 'feishu').status, 'queued')
  assert.equal(shown.status, 'queued', 'still waiting on Feishu and passport channels')

  const passportInbox = await api('GET', '/v1/passport/notifications', undefined, ownerPassport.deviceToken)
  assert.equal(passportInbox.data.notifications.some(item => item.id === queued.data.notification.id), true)
  const ack = await api('POST', `/v1/passport/notifications/${queued.data.notification.id}/ack`, {}, ownerPassport.deviceToken)
  assert.equal(ack.data.notification.deliveries.find(item => item.channel === 'dsh').status, 'delivered')
  assert.equal(ack.data.notification.deliveries.find(item => item.channel === 'passport').status, 'delivered')
  assert.equal(ack.data.notification.deliveries.find(item => item.channel === 'feishu').status, 'queued')
  assert.equal(ack.data.notification.status, 'queued', 'Feishu delivery has no sender adapter yet and remains honestly queued')

  const twoChannels = await api('POST', '/v1/notifications', { kind: 'todo', title: '待办：核对', body: '核对报价', channels: ['dsh', 'passport'], dedupeKey: 'todo:quote:1' }, alpha.token)
  await api('GET', '/v1/overview', undefined, alpha.token)
  const completed = await api('POST', `/v1/passport/notifications/${twoChannels.data.notification.id}/ack`, {}, ownerPassport.deviceToken)
  assert.equal(completed.data.notification.status, 'delivered')
  assert.equal(completed.data.notification.deliveries.every(item => item.status === 'delivered'), true)
  for (const channels of [[], ['sms'], ['dsh', 'dsh']]) {
    assert.equal((await api('POST', '/v1/notifications', { kind: 'approval', title: 'bad channel', channels }, alpha.token)).status, 400)
  }
  assert.equal(fs.readFileSync(dataFile, 'utf8').includes(ownerPassport.deviceToken), false)
})

test('real Feishu OAuth path maps open/union IDs to a server-only identity and matches the same person across company and passport flows', async t => {
  const identities = {
    'owner-code': { name: 'Alice Real', open_id: 'ou_alpha_alice', union_id: 'on_alpha_alice' },
    'employee-code': { name: 'Erin Employee', open_id: 'ou_alpha_erin', union_id: 'on_alpha_erin' },
  }
  const faux = http.createServer(async (req, res) => {
    const reply = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
    if (req.method === 'POST' && req.url === '/token') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      return reply(200, { access_token: `access-${body.code}`, token_type: 'Bearer' })
    }
    if (req.method === 'GET' && req.url === '/userinfo') {
      const code = String(req.headers.authorization || '').replace(/^Bearer access-/, '')
      const who = identities[code]
      return who ? reply(200, { code: 0, data: who }) : reply(401, { code: 1, msg: 'unknown mock token' })
    }
    reply(404, { error: 'not found' })
  })
  await new Promise(resolve => faux.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => faux.close(resolve)))
  const fauxBase = `http://127.0.0.1:${faux.address().port}`
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-feishu-'))
  t.after(() => { assert.match(path.basename(root), /^ucn-feishu-/); fs.rmSync(root, { recursive: true, force: true }) })
  const dataFile = path.join(root, 'state.json')
  const gateway = createGateway({ dataFile, devAuth: false, publicBaseUrl: 'http://127.0.0.1:8787', feishu: { appId: 'cli_test_app_id', appSecret: 'fake-test-secret', authorizeUrl: `${fauxBase}/authorize`, tokenUrl: `${fauxBase}/token`, userInfoUrl: `${fauxBase}/userinfo` } })
  const address = await gateway.listen(0)
  t.after(() => gateway.close())
  const base = `http://127.0.0.1:${address.port}`
  async function api(method, pathname, body, token) {
    const headers = { accept: 'application/json' }
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (token) headers.authorization = `Bearer ${token}`
    const response = await fetch(base + pathname, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await response.text()
    let data
    try { data = JSON.parse(text) } catch { data = text }
    return { status: response.status, data }
  }
  const started = await api('POST', '/v1/auth/feishu/start', { agentId: 'agent_real_feishu', companyName: 'Real Identity Co', action: 'create', networkName: 'Real Feishu Network' })
  assert.equal(started.status, 200, JSON.stringify(started.data))
  assert.match(started.data.verificationUrl, new RegExp(`^${fauxBase}/authorize`))
  assert.equal(new URL(started.data.verificationUrl).searchParams.has('scope'), false, 'default OAuth URL must not request the invalid user_profile scope')
  const scopedGateway = createGateway({ dataFile: path.join(root, 'explicit-scope.json'), devAuth: false, publicBaseUrl: 'http://127.0.0.1:8787', feishu: { appId: 'cli_test_app_id', appSecret: 'fake-test-secret', scope: 'offline_access', authorizeUrl: `${fauxBase}/authorize`, tokenUrl: `${fauxBase}/token`, userInfoUrl: `${fauxBase}/userinfo` } })
  const scopedAddress = await scopedGateway.listen(0)
  t.after(() => scopedGateway.close())
  const scopedStart = await fetch(`http://127.0.0.1:${scopedAddress.port}/v1/auth/feishu/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agentId: 'agent_real_feishu', companyName: 'Real Identity Co', action: 'create', networkName: 'Real Feishu Network' }) }).then(response => response.json())
  assert.equal(new URL(scopedStart.verificationUrl).searchParams.get('scope'), 'offline_access', 'an explicitly configured approved scope must be preserved')
  const callback = await api('GET', `/auth/feishu/callback?code=owner-code&state=${started.data.flowId}`)
  assert.equal(callback.status, 200)
  assert.match(callback.data, /飞书身份确认完成/)
  const approved = await api('GET', `/v1/auth/feishu/poll?flowId=${started.data.flowId}`)
  assert.equal(approved.data.status, 'approved')
  assert.equal(approved.data.owner.name, 'Alice Real')
  const token = approved.data.token
  const org = await api('GET', '/v1/organization', undefined, token)
  assert.equal(org.data.people[0].identityProvider, 'feishu')
  assert.equal(org.data.people[0].identityLinked, true)
  assert.equal(JSON.stringify(org.data).includes('ou_alpha_alice'), false, 'raw Feishu IDs stay server-side, not in directory responses')
  assert.equal(JSON.stringify(await api('GET', '/v1/me', undefined, token)).includes('on_alpha_alice'), false)

  const code = await api('POST', '/v1/passport/enrollment-codes', { title: 'Engineer' }, token)
  const enrolledStart = await api('POST', '/v1/passport/enroll', { deviceId: 'passport-real-erin', name: 'Erin Badge', code: code.data.code })
  assert.equal(enrolledStart.status, 200, JSON.stringify(enrolledStart.data))
  const deviceCallback = await api('GET', `/auth/feishu/callback?code=employee-code&state=${enrolledStart.data.flowId}`)
  assert.equal(deviceCallback.status, 200)
  const enrolled = await api('GET', `/v1/passport/enroll/poll?flowId=${enrolledStart.data.flowId}`)
  assert.equal(enrolled.data.status, 'approved')
  assert.equal(enrolled.data.person.name, 'Erin Employee')
  assert.notEqual(enrolled.data.person.id, approved.data.owner.id)
  assert.equal(enrolled.data.person.identityProvider, 'feishu')
  assert.equal(enrolled.data.person.membership.role, 'employee')
  assert.equal(enrolled.data.device.joinMethod, 'feishu-oauth')
  assert.equal(enrolled.data.device.organizationId, approved.data.member.id)

  const secondCode = await api('POST', '/v1/passport/enrollment-codes', { title: 'Owner Badge' }, token)
  const ownerDeviceStart = await api('POST', '/v1/passport/enroll', { deviceId: 'passport-real-alice', name: 'Alice Badge', code: secondCode.data.code })
  await api('GET', `/auth/feishu/callback?code=owner-code&state=${ownerDeviceStart.data.flowId}`)
  const ownerDevice = await api('GET', `/v1/passport/enroll/poll?flowId=${ownerDeviceStart.data.flowId}`)
  assert.equal(ownerDevice.data.person.id, approved.data.owner.id, 'same Feishu union identity maps to the same person')
  assert.equal(ownerDevice.data.device.joinMethod, 'feishu-oauth')
  const saved = fs.readFileSync(dataFile, 'utf8')
  assert.equal(saved.includes('"openId"') && saved.includes('ou_alpha_alice'), true, 'the external Feishu link is persisted server-side')
  assert.equal(saved.includes(enrolled.data.deviceToken), false)
  assert.equal(saved.includes(token), false)
  assert.equal(saved.includes('access-owner-code'), false)
})

test('any Feishu-authenticated reader in a network gets read-only access to its organization graphs and shared context', async t => {
  const { api, gateway } = await fixture(t)
  assert.equal((await api('POST', '/v1/auth/feishu/start', { action: 'login' })).status, 409, 'nothing to join before a network exists')
  const alpha = await createNetwork(api, 'agent_company_alpha', 'Alpha Company', 'Alice Owner', 'Visible Network')
  const invitation = await invite(api, alpha.token, 'Beta invitation')
  const beta = await joinNetwork(api, 'agent_company_beta', 'Beta Studio', 'Bob Owner', invitation.code)
  await api('POST', '/v1/context', { items: [{ key: 'profile', kind: 'profile', title: 'Alpha Company', content: 'Shared company profile for the network.', tags: ['agent-company'] }] }, alpha.token)
  const listed = await api('GET', '/v1/networks')
  assert.equal(listed.status, 200)
  assert.equal(listed.data.networks.length, 1)
  assert.equal(listed.data.networks[0].id, alpha.network.id)
  assert.equal(listed.data.networks[0].counts.organizations, 2)
  assert.equal(JSON.stringify(listed.data).includes('Alice Owner'), false, 'public network discovery does not list people')

  const login = await api('POST', '/v1/auth/feishu/start', { action: 'login' })
  assert.equal(login.status, 200, JSON.stringify(login.data))
  assert.equal(login.data.networkId, alpha.network.id, 'a single network is selected automatically')
  const page = await api('GET', new URL(login.data.verificationUrl).pathname, undefined, undefined, true)
  assert.match(page.data, /登录 Context 网络/)
  await api('POST', `/auth/dev/${login.data.flowId}/approve`, { displayName: 'Reader One', subject: 'reader-one' }, undefined, true)
  const reader = await api('GET', `/v1/auth/feishu/login/poll?flowId=${login.data.flowId}`)
  assert.equal(reader.data.status, 'approved')
  assert.match(reader.data.token, /^ucn_/)
  assert.equal(reader.data.person.kind, 'human')
  assert.equal(reader.data.person.name, 'Reader One')
  assert.deepEqual(reader.data.network.id, alpha.network.id)
  assert.equal((await api('GET', '/v1/me', undefined, reader.data.token)).data.me.kind, 'human')
  const organizations = await api('GET', '/v1/organizations', undefined, reader.data.token)
  assert.equal(organizations.status, 200, JSON.stringify(organizations.data))
  assert.equal(organizations.data.organizations.length, 2)
  assert.equal(organizations.data.organizations.some(org => org.organization.name === 'Beta Studio' && org.people.some(person => person.name === 'Bob Owner')), true)
  const context = await api('GET', '/v1/context', undefined, reader.data.token)
  assert.equal(context.status, 200)
  assert.equal(context.data.items.some(item => item.title === 'Alpha Company' && item.content.includes('Shared company profile')), true)
  const overview = await api('GET', '/v1/overview', undefined, reader.data.token)
  assert.equal(overview.status, 200)
  assert.equal(overview.data.me.kind, 'human')
  assert.equal(overview.data.items.some(item => item.title === 'Alpha Company'), true)
  assert.equal((await api('POST', '/v1/context', { items: [{ key: 'x', kind: 'update', title: 'x', content: 'not allowed' }] }, reader.data.token)).status, 403)
  assert.equal((await api('POST', '/v1/networks/invites', { label: 'no' }, reader.data.token)).status, 403)
  assert.equal((await api('POST', '/v1/passport/pairing-code', {}, reader.data.token)).status, 403)
  const manager = await api('GET', '/v1/organization', undefined, reader.data.token)
  assert.equal(manager.status, 404, 'a bare reader has no own organization; use the network organizations list')
  assert.equal(gateway.state.networks[0].members.find(member => member.id === reader.data.person.id).scopes.includes('context:write'), false)

  const secondLogin = await api('POST', '/v1/auth/feishu/start', { action: 'login' })
  await api('POST', `/auth/dev/${secondLogin.data.flowId}/approve`, { displayName: 'Reader Two', subject: 'reader-two' }, undefined, true)
  const secondReader = await api('GET', `/v1/auth/feishu/login/poll?flowId=${secondLogin.data.flowId}`)
  assert.notEqual(secondReader.data.person.id, reader.data.person.id)
  assert.equal((await api('GET', '/v1/organizations', undefined, secondReader.data.token)).data.organizations.length, 2, 'a different authenticated Feishu account sees the same network read-only view')

  const gamma = await createNetwork(api, 'agent_company_gamma', 'Gamma Lab', 'Gina Owner', 'Other Network')
  assert.equal((await api('POST', '/v1/auth/feishu/start', { action: 'login' })).status, 400, 'multiple networks require an explicit choice')
  const chosen = await api('POST', '/v1/auth/feishu/start', { action: 'login', networkId: gamma.network.id })
  assert.equal(chosen.status, 200)
  assert.equal(chosen.data.networkId, gamma.network.id)
  assert.equal((await api('POST', '/v1/auth/feishu/start', { action: 'login', networkId: 'net_notreal' })).status, 400)
})

test('strict validation: no silent production mock auth, bounded inputs and unknown routes', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-gateway-'))
  t.after(() => { assert.match(path.basename(dir), /^ucn-gateway-/); fs.rmSync(dir, { recursive: true, force: true }) })
  const gateway = createGateway({ dataFile: path.join(dir, 'state.json'), devAuth: false })
  const address = await gateway.listen(0)
  t.after(() => gateway.close())
  const base = `http://127.0.0.1:${address.port}`
  const health = await (await fetch(`${base}/v1/health`)).json()
  assert.equal(health.auth.configured, false)
  assert.equal(health.counts.networks, 0)
  const start = await fetch(`${base}/v1/auth/feishu/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agentId: 'agent_1234', companyName: 'Test', action: 'create', networkName: 'Test Network' }) })
  assert.equal(start.status, 503)
  assert.match((await start.json()).error, /飞书鉴权尚未配置/)
  assert.equal((await fetch(`${base}/auth/dev/flow_deadbeef`)).status, 404)
  assert.equal((await fetch(`${base}/v1/does-not-exist`)).status, 401)

  const dev = await fixture(t)
  assert.equal((await dev.api('POST', '/v1/auth/feishu/start', { agentId: 'agent_1234', companyName: 'Test', action: 'create', networkName: '' })).status, 400)
  assert.equal((await dev.api('POST', '/v1/auth/feishu/start', { agentId: 'agent_1234', companyName: 'Test', action: 'join', inviteCode: 'not-real' })).status, 410)
  const created = await createNetwork(dev.api, 'agent_1234', 'Test', 'Test Owner', 'Test Network')
  const token = created.token
  for (const body of [
    { items: [] },
    { items: [{ key: 'x', kind: 'secret', title: 'x', content: 'x' }] },
    { items: [{ key: 'ok', kind: 'profile', title: 'x', content: 'x', visibility: 'public-everywhere' }] },
    { items: Array.from({ length: 31 }, (_, i) => ({ key: `k${i}`, kind: 'update', title: 'x', content: 'x' })) },
  ]) {
    assert.equal((await dev.api('POST', '/v1/context', body, token)).status, 400, JSON.stringify(body).slice(0, 120))
  }
  assert.equal((await dev.api('POST', '/v1/messages', { toMemberId: 'org_does_not_exist', body: 'x' }, token)).status, 404)
  assert.equal((await dev.api('POST', '/v1/links', { toMemberId: 'org_does_not_exist', relation: 'collaborates_with' }, token)).status, 404)
  assert.equal((await dev.api('GET', '/v1/does-not-exist', undefined, token)).status, 404)
  assert.equal((await dev.api('POST', '/v1/context', { items: [{ key: 'profile', kind: 'profile', title: 'x', content: 'x', tags: Array(13).fill('x') }] }, token)).status, 400)
})
