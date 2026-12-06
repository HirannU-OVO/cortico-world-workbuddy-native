// PLAN-v3 ?3.2?3.3; MIT port from R@c6053b7 src/upstream.ts:1932-1973,2032-2098,2254-2467,2523-2577,2599-2625 (+ UA constants); TypeScript types erased.
import { randomBytes, randomUUID } from 'node:crypto';
import { deriveDeviceId } from './device-id.js';
import { knownRegionOf as regionOf, globalBase } from '../urls.js';
const CN_BILLING_BASE = 'https://www.codebuddy.cn';
const CLIENT_UA = 'CLI/2.63.2 CodeBuddy/2.63.2';
const PRODUCT_UA = 'WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0';
export const APP_VERSION = PRODUCT_UA.match(/WorkBuddy\/([^\s]+)/u)?.[1] ?? '5.8.3';
function originReferer(credential) {
    return regionOf(credential.domain) === 'global' ? globalBase(credential.domain) : CN_BILLING_BASE;
}
function legacyCommonHeaders(credential) {
    return {
        'Accept': 'application/json, text/plain, */*',
        'X-Requested-With': 'XMLHttpRequest',
        'Origin': originReferer(credential),
        'Referer': `${originReferer(credential)}/`,
        'User-Agent': CLIENT_UA
    };
}
function commonHeaders(credential, identity = {}) {
    const headers = legacyCommonHeaders(credential);
    if (profileOf(identity) === 'balanced') {
        headers['X-CodeBuddy-Request'] = '1';
        headers['Accept-Language'] = acceptLanguageOf(credential);
    }
    return headers;
}
function conversationHeaders(shape, identity = {}, stableConversationId) {
    const officialIds = shape === 'chat' && identity.usageIdentity === true;
    const id = officialIds ? uuidv7 : randomUUID;
    const messageId = id();
    const conversationRequestId = id();
    return {
        'X-Conversation-ID': stableConversationId ?? id(),
        'X-Conversation-Request-ID': conversationRequestId,
        ...profileOf(identity) === 'balanced' ? {
            'X-Root-Request-ID': conversationRequestId
        } : {},
        'X-Conversation-Message-ID': messageId,
        ...officialIds ? {
            'X-Request-ID': messageId
        } : {}
    };
}
export function uuidv7(nowMs = Date.now()) {
    const bytes = randomBytes(16);
    for(let index = 0; index < 6; index++){
        bytes[index] = Math.floor(nowMs / 2 ** (8 * (5 - index))) & 0xff;
    }
    bytes[6] = bytes[6] & 0x0f | 0x70;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    return bytes.toString('hex');
}
export const DEFAULT_WIRE_PROFILE = 'balanced';
function profileOf(identity) {
    return identity.profile ?? DEFAULT_WIRE_PROFILE;
}
const ATTRIBUTION_CLIENT_NAME = 'WorkBuddy';
function acceptLanguageOf(credential) {
    return regionOf(credential.domain) === 'global' ? 'en-US' : 'zh-CN';
}
function attributionHeaders(identity) {
    if (profileOf(identity) !== 'balanced') return {
        'X-Product': 'SaaS'
    };
    return {
        'X-Agent-Purpose': 'conversation',
        'X-IDE-Name': ATTRIBUTION_CLIENT_NAME,
        'X-IDE-Type': ATTRIBUTION_CLIENT_NAME,
        'X-IDE-Version': APP_VERSION,
        'X-Product': ATTRIBUTION_CLIENT_NAME
    };
}
function deviceHeaders(credential, identity) {
    if (profileOf(identity) !== 'balanced') return {};
    if (identity.deviceTier === 'real') {
        return identity.deviceReal === undefined || identity.deviceReal === '' ? {} : {
            'X-Device-Token': identity.deviceReal
        };
    }
    const headers = {};
    if (identity.deviceToken !== undefined && identity.deviceToken !== '') {
        headers['X-Device-Token'] = identity.deviceToken;
    }
    const salt = identity.deviceSalt;
    const override = identity.deviceProfile;
    const derivedMachine = salt !== undefined && salt !== '' && credential.uid !== '' ? deriveDeviceId(credential.uid, 'machine', salt) : '';
    const derivedSession = salt !== undefined && salt !== '' && credential.uid !== '' ? deriveDeviceId(credential.uid, 'session', salt) : '';
    const machineId = override?.machineId !== undefined && override.machineId !== '' ? override.machineId : derivedMachine;
    const sessionId = override?.sessionId !== undefined && override.sessionId !== '' ? override.sessionId : derivedSession;
    if (machineId !== '') headers['X-Machine-ID'] = machineId;
    if (sessionId !== '') headers['X-Session-ID'] = sessionId;
    return headers;
}
function catalogIdentityHeaders(credential) {
    const hasUser = credential.uid !== '';
    return {
        ...hasUser ? {
            'X-User-Id': credential.uid
        } : {},
        ...hasUser && credential.enterpriseId !== undefined && credential.enterpriseId !== '' ? {
            'X-Enterprise-Id': credential.enterpriseId,
            'X-Tenant-Id': credential.enterpriseId
        } : {},
        ...credential.domain === '' ? {} : {
            'X-Domain': credential.domain
        }
    };
}
function chatHeaders(credential, identity = {}, stableConversationId) {
    const headers = {
        ...commonHeaders(credential, identity),
        'Content-Type': 'application/json',
        ...credential.uid === '' ? {
            'X-No-User-Id': '1'
        } : {
            'X-User-Id': credential.uid
        },
        ...credential.enterpriseId === undefined || credential.enterpriseId === '' ? {
            'X-No-Enterprise-Id': '1'
        } : {
            'X-Enterprise-Id': credential.enterpriseId
        },
        ...credential.domain === '' ? {
            'X-No-Department-Info': '1'
        } : {
            'X-Domain': credential.domain
        },
        ...attributionHeaders(identity),
        ...deviceHeaders(credential, identity),
        ...conversationHeaders('chat', identity, stableConversationId)
    };
    return headers;
}
function refreshHeaders(credential) {
    const headers = {
        ...legacyCommonHeaders(credential),
        'X-Refresh-Token': credential.refreshToken,
        'X-Auth-Refresh-Source': 'workbuddy'
    };
    if (credential.enterpriseId !== undefined && credential.enterpriseId !== '') {
        headers['X-Enterprise-Id'] = credential.enterpriseId;
    }
    return headers;
}
function billingHeaders(credential, identity = {}) {
    const balanced = profileOf(identity) === 'balanced';
    const headers = {
        'Authorization': `Bearer ${credential.accessToken}`,
        'Accept': 'application/json',
        'Content-Type': 'application/json'
    };
    if (balanced) {
        headers['User-Agent'] = `WorkBuddy/${APP_VERSION}`;
        headers['X-Requested-With'] = 'XMLHttpRequest';
        headers['X-CodeBuddy-Request'] = '1';
        headers['Accept-Language'] = acceptLanguageOf(credential);
        headers['Origin'] = originReferer(credential);
        headers['Referer'] = `${originReferer(credential)}/`;
    }
    if (credential.uid !== '') headers['X-User-Id'] = credential.uid;
    if (credential.enterpriseId !== undefined && credential.enterpriseId !== '') {
        headers['X-Enterprise-Id'] = credential.enterpriseId;
        headers['X-Tenant-Id'] = credential.enterpriseId;
    }
    if (credential.domain !== '') headers['X-Domain'] = credential.domain;
    if (balanced) Object.assign(headers, attributionHeaders(identity), deviceHeaders(credential, identity));
    return headers;
}
export { chatHeaders, refreshHeaders, billingHeaders, catalogIdentityHeaders, legacyCommonHeaders };
