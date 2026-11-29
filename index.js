// Independent interoperating extension. No TT implementation or model calls.
// Safe recent linkage diagnostics are available in ordinary builds.
let diagnostic = null, diagnosticCallSequence = 0, diagnosticLastTask = '';
const dEvent = (stage, detail = {}) => { try { diagnostic?.event(stage, { generation: connectionGeneration, ...detail }); } catch {} };
const dRun = (stage, fn, detail = {}) => diagnostic ? diagnostic.run(stage, fn, { generation: connectionGeneration, ...detail }) : fn();
const TOOL = 'yancang_single_card';
const OWNER = 'yancang-pc-single-card-v1';
const CHUNK = 96 * 1024, MAX_CARD = 64 * 1024 * 1024;
const STORAGE_KEY = 'yancangPCRegistration'; // Registration plus this extension's local device authorization.
const CLIENT_KEY = 'yancangPCClient';
const ENABLED_KEY = 'yancangPCEnabled';
const ENDPOINT = 'http://127.0.0.1:18770/mcp';
let reconnectTimer = null, reconnectDelay = 1500, pairGeneration = 0, pairCallId = null, enabled = true;
let pairQueue = Promise.resolve();
let connection = null, registrationId = null, callId = null, busy = false, stopped = false;
let pairedConnection = null;
let expiryTimer = null, pollTimer = null, polling = false;
let entries = new Map(), catalogRequest = '', lastReceiveOperation = '';
let receiveCleanupGeneration = -1;
let refreshNeeded = false, thumbnailBusy = false;
const serialCalls = { tail: Promise.resolve() };
let operationGeneration = 0, currentTask = null;
let connectionGeneration = 0, actionGeneration = 0, connecting = false, ready = false;
let startupCleanup = Promise.resolve(), connectionCleanup = Promise.resolve();
const captureConnection = () => ({ value: connection, registration: registrationId, generation: connectionGeneration });
const isCurrent = scope => scope.generation === connectionGeneration && scope.value === connection && scope.registration === registrationId;
const requireCurrent = scope => { if (!isCurrent(scope)) { dEvent("scope_stale", { generation: scope.generation, current: false }); throw new Error("stale_connection"); } };
const panel = document.createElement('div');
panel.id = 'yancang-pc';
panel.innerHTML = `<div class="inline-drawer">
<div class="inline-drawer-toggle inline-drawer-header"><b>砚藏 PC 联动</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
<div class="inline-drawer-content">
<div data-pairing>运行砚藏 PC 后将自动连接，首次请在砚藏中允许连接。<input data-code hidden>
</div>
<div class="yc-actions" data-connection-actions><button data-action="connect" class="menu_button" hidden>启用 PC 联动</button><button data-action="disconnect" class="menu_button">关闭 PC 联动</button></div>
<div data-pending hidden></div>
<div class="yc-actions"><button data-action="cancel" class="menu_button" hidden>取消本次传输</button></div>
<div data-time hidden></div><output role="status">未连接</output>
<button data-action="refresh" class="menu_button" hidden>刷新角色列表</button>
<details data-backup hidden><summary>备用：发送TT当前角色</summary><button data-action="send" class="menu_button">发送当前角色至砚藏预览</button></details>
</div></div>`;
function updatePanel() {
    const connected = ready && !!connection && connection.expiresAt > Date.now();
    panel.querySelector('[data-pairing]').hidden = !enabled || connected;
    panel.querySelector('[data-action="connect"]').hidden = enabled;
    panel.querySelector('[data-time]').hidden = true;
    panel.querySelector('[data-action="disconnect"]').hidden = !enabled;
    panel.querySelector('[data-backup]').hidden = !connected || currentTask?.direction !== 'from_tt' || !!currentTask.entryId;
    const pending = connected && currentTask?.direction === 'to_tt';
    panel.querySelector('[data-pending]').hidden = !pending;
    panel.querySelector('[data-action="cancel"]').hidden = !connected || !currentTask;
    panel.querySelector('[data-action="refresh"]').hidden = !refreshNeeded;
}
const status = text => { panel.querySelector('output').textContent = text; updatePanel(); };
const host = () => {
    const h = window.__TAURITAVERN__;
    if (!h?.api?.mcp || !h?.invoke?.safeInvoke) throw new Error('host_unavailable');
    return h;
};
async function settingsModule() { return await import('../../../extensions.js'); }
async function requestHeaders() { return (await import('../../../../script.js')).getRequestHeaders(); }
async function checkBridge() {
    // Older PC versions also answer HEAD with 405. Only check for a listener.
    try {
        await fetch(ENDPOINT, { method: 'HEAD', mode: 'no-cors', credentials: 'omit',
            cache: 'no-store', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(1200) });
    } catch { throw Error('bridge_offline'); }
}
async function checkProxy() {
    const settings = await dRun('proxy', () => host().invoke.safeInvoke('get_tauritavern_settings'));
    const proxy = settings?.requestProxy ?? settings?.request_proxy;
    if (proxy?.enabled !== false) throw new Error('proxy_enabled');
}
function decodeCode(text) {
    if (!text.startsWith('YC-TT1.') || text.length > 2048) throw new Error('invalid_code');
    let code;
    try { code = JSON.parse(atob(text.slice(7))); } catch { throw new Error('invalid_code'); }
    if (code.version !== 1 || !Number.isInteger(code.port) || code.port < 1024 || code.port > 65535 ||
        !/^[a-f0-9]{32}$/.test(code.sessionId) || !/^[a-f0-9]{64}$/.test(code.capability) ||
        !Number.isFinite(code.expiresAt) || code.expiresAt <= Date.now()) throw new Error('invalid_code');
    return code;
}
async function forgetRegistration(id) {
    if (!id) return;
    const api = host().api.mcp;
    const record = (await dRun('registration_list', () => api.servers.list())).servers.find(s => s.id === id);
    // Never delete a registration not owned by this extension.
    if (record && record.displayName === OWNER && /^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(record.endpoint)) {
        await dRun('permission_off', () => api.tools.setPermission({ registrationId: id, nativeName: TOOL, permission: 'off' }));
        await dRun('registration_pause', () => api.servers.setState({ registrationId: id, state: 'paused' }));
        await dRun('registration_remove', () => api.servers.remove(id));
    }
    const module = await settingsModule();
    if (module.extension_settings[STORAGE_KEY] === id) {
        delete module.extension_settings[STORAGE_KEY];
        (await import('../../../../script.js')).saveSettingsDebounced();
    }
}
function disconnect(notify = true, invalidateAction = true) {
    pairGeneration++; clearTimeout(reconnectTimer);
    const scope = captureConnection(), execution = callId;
    // Detach before any native await: an old poll must not reanimate the UI,
    // and a queued call must never borrow a later registration/capability.
    dEvent('local_detach', { current: !!connection });
    connectionGeneration++; operationGeneration++;
    if (invalidateAction) actionGeneration++;
    clearTimeout(expiryTimer); clearTimeout(pollTimer); expiryTimer = null; pollTimer = null;
    connection = null; registrationId = null; callId = null; currentTask = null;
    pairedConnection = null;
    ready = false; connecting = false; stopped = true; polling = false;
    if (invalidateAction) busy = false;
    entries.clear(); catalogRequest = ''; serialCalls.tail = Promise.resolve();
    panel.querySelector('input').value = ''; updatePanel();
    const cleanup = (async () => {
    if (execution) {
        try { await dRun('cancel_execution', () => host().invoke.safeInvoke('cancel_legacy_mcp_tool_call', { dto: { executionCallId: execution } })); } catch { /* No payload diagnostics. */ }
    }
    let peerEnded = false;
    if (notify && scope.value && scope.registration && scope.value.expiresAt > Date.now()) {
        try { peerEnded = (await dRun('notify_peer', () => performCall('disconnect', {}, scope, true), { generation: scope.generation })).disconnected === true; } catch { /* An unreachable peer is not proof that its authorization ended. */ }
    }
    try { await forgetRegistration(scope.registration); } catch { /* Next startup retries the nonsecret owned ID. */ }
    return peerEnded;
    })();
    // A new pairing waits for old native teardown. Otherwise a late explicit
    // disconnect could terminate the same authorization after it was re-pasted.
    connectionCleanup = Promise.allSettled([connectionCleanup, cleanup]).then(() => {});
    return cleanup;
}
function call(action, extra = {}) {
    const scope = captureConnection();
    const call = ++diagnosticCallSequence;
    dEvent('queue_begin', { kind: action, call, generation: scope.generation });
    const attempt = serialCalls.tail.then(() => { dEvent('queue_end', { kind: action, call, generation: scope.generation }); return performCall(action, extra, scope, false, call); });
    serialCalls.tail = attempt.catch(() => {});
    return attempt;
}
async function performCall(action, extra = {}, scope = captureConnection(), detached = false, diagnosticCall = ++diagnosticCallSequence) {
    if (!detached) requireCurrent(scope);
    if (!scope.value || !scope.registration || scope.value.expiresAt <= Date.now()) throw new Error('expired');
    await checkProxy();
    if (!detached) requireCurrent(scope);
    const announce = action === 'status' && pairedConnection === scope.value && scope.value.reportAutoReceive === true;
    const argumentsJson = JSON.stringify({ sessionId: scope.value.sessionId, capability: scope.value.capability, action, clientRevision: 2,
        ...(announce ? { autoReceive: true } : {}),
        ...(action === 'status' && pairedConnection === scope.value && scope.value.reportResources === true ? { resources: true } : {}),
        ...(action === 'status' && pairedConnection === scope.value && scope.value.reportExtraResources === true ? { extraResources: true } : {}), ...extra });
    if (new TextEncoder().encode(argumentsJson).length > 256 * 1024) throw new Error('size_limit');
    const id = crypto.randomUUID(); if (!detached) callId = id;
    let result;
    try {
        await dRun('native_start', () => host().invoke.safeInvoke('start_legacy_mcp_tool_call', { dto: { executionCallId: id } }), { kind: action, call: diagnosticCall, generation: scope.generation });
        if (!detached) requireCurrent(scope);
        result = await dRun('native_call', () => host().invoke.safeInvoke('call_legacy_mcp_tool', { locale: navigator.language || 'en', dto: {
            executionCallId: id, toolId: `mcp/${scope.registration}:${TOOL}`, argumentsJson,
        } }), { kind: action, call: diagnosticCall, generation: scope.generation });
        try { diagnostic?.result(result, { call: diagnosticCall, generation: scope.generation }); } catch {}
    } finally { if (callId === id) callId = null; }
    if (!detached) requireCurrent(scope);
    if (result.outcome !== 'known_response') throw new Error(result.outcome === 'outcome_unknown' ? 'unknown' : 'permission_or_connection');
    if (result.response?.kind !== 'tool_result' || result.response.isError) throw new Error('rejected');
    let value;
    try { value = JSON.parse(result.response.structuredJson || result.response.textBlocks.map(b => b.text).join('')); }
    catch { throw new Error('invalid_response'); }
    if (value.operationCancelled) throw new Error('cancelled');
    return value;
}
function encode(bytes) {
    let text = '';
    for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(text);
}
async function connect() {
    dEvent('click_connect');
    const field = panel.querySelector('input'), text = field.value.trim();
    field.value = '';
    const parsed = decodeCode(text); dEvent('decode_ok');
    if (!window.confirm('允许本次同机角色卡联动？仅传输你明确选择的角色卡，连接短时有效，不调用模型。')) { dEvent('confirm', { accepted: false }); status('本次连接已取消'); return; }
    dEvent('confirm', { accepted: true });
    if (connection?.sessionId === parsed.sessionId) { dEvent('same_connection'); status('本次连接仍有效，可继续原任务'); return; }
    status('正在连接砚藏…');
    const wasBusy = busy;
    const ending = disconnect(true, false);
    const generation = connectionGeneration;
    const active = () => { if (generation !== connectionGeneration) throw new Error('stale_connection'); };
    await ending; active(); stopped = false; busy = wasBusy; connecting = true;
    await dRun('startup_cleanup', () => startupCleanup); await dRun('connection_cleanup', () => connectionCleanup); active();
    await checkProxy();
    active(); connection = parsed;
    const api = host().api.mcp;
    const registration = await dRun('registration_create', () => api.servers.create({ displayName: OWNER,
        endpoint: `http://127.0.0.1:${parsed.port}/mcp`, headers: {}, protocolVersion: '2025-03-26' }));
    if (generation !== connectionGeneration) { await forgetRegistration(registration.id); throw new Error("stale_connection"); }
    registrationId = registration.id;
    const module = await settingsModule();
    active(); module.extension_settings[STORAGE_KEY] = registrationId;
    (await import('../../../../script.js')).saveSettingsDebounced();
    await dRun('registration_activate', () => api.servers.setState({ registrationId, state: 'active' })); active();
    await dRun('discover', () => api.servers.discover(registrationId)); active();
    await dRun('permission_allow', () => api.tools.setPermission({ registrationId, nativeName: TOOL, permission: 'allow' })); active();
    const info = await call('status');
    active();
    if (info.connected !== true) throw new Error('invalid_response');
    connecting = false; ready = true;
    status('已连接砚藏，返回砚藏继续'); schedulePoll();
    expiryTimer = setTimeout(async () => {
        if (connection !== parsed) return;
        const ending = disconnect(); const endedGeneration = connectionGeneration;
        await ending;
        if (endedGeneration === connectionGeneration) status('连接已到期，请重新连接');
    }, Math.max(1, parsed.expiresAt - Date.now()));
}
// PC mode uses the same explicit card transfer operations, with persistent device
// approval instead of a pasted code. TT extensions share one host trust boundary.
function pairPc() {
    if (!enabled || connecting || ready) return Promise.resolve();
    const attempt=++pairGeneration;connecting=true;
    const work=pairQueue.then(()=>pairAttempt(attempt));pairQueue=work.catch(()=>{});return work;
}
async function pairAttempt(attempt) {
    let module=null, localRegistration=null, created=false, execution=null;
    const active=()=>{if(attempt!==pairGeneration||module?.extension_settings[ENABLED_KEY]===false)throw Error('stale_pair');};
    const checked=async work=>{const value=await work;active();return value;};
    try {
        active();module=await settingsModule();
        if (attempt===pairGeneration && module.extension_settings[ENABLED_KEY]===false) {
            enabled=false;status('PC 联动已关闭');return;
        }
        active();
        await checked(connectionCleanup); await checked(checkBridge()); await checked(checkProxy());
        let client = module.extension_settings[CLIENT_KEY];
        if (!client || !/^[a-f0-9]{32}$/.test(client.clientId) || !/^[a-f0-9]{64}$/.test(client.secret)) {
            const secret = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2,'0')).join('');
            client = { clientId: crypto.randomUUID().replaceAll('-',''), secret };
            module.extension_settings[CLIENT_KEY] = client;
            (await checked(import('../../../../script.js'))).saveSettingsDebounced();
        }
        if (!registrationId) {
            const prior = module.extension_settings[STORAGE_KEY];
            const registrations = (await checked(host().api.mcp.servers.list())).servers;
            const existing = registrations.find(row => row.id === prior && row.displayName === OWNER && row.endpoint === ENDPOINT);
            if(!existing&&prior)await checked(forgetRegistration(prior));
            const registration = existing || await host().api.mcp.servers.create({displayName:OWNER,endpoint:ENDPOINT,headers:{},protocolVersion:'2025-03-26'});
            localRegistration=registration.id;created=!existing;active();registrationId=localRegistration;module.extension_settings[STORAGE_KEY]=localRegistration;
            (await checked(import('../../../../script.js'))).saveSettingsDebounced();
            await checked(host().api.mcp.servers.setState({registrationId:localRegistration,state:'active'}));
        }
        localRegistration=localRegistration||registrationId;active();
        await checked(host().api.mcp.servers.discover(localRegistration));
        await checked(host().api.mcp.tools.setPermission({registrationId:localRegistration,nativeName:'yancang_pc_pair',permission:'allow'}));
        execution=crypto.randomUUID();pairCallId=execution;
        await checked(host().invoke.safeInvoke('start_legacy_mcp_tool_call',{dto:{executionCallId:execution}}));
        const result=await checked(host().invoke.safeInvoke('call_legacy_mcp_tool',{locale:navigator.language || 'en',dto:{executionCallId:execution,toolId:`mcp/${localRegistration}:yancang_pc_pair`,argumentsJson:JSON.stringify(client)}}));
        if(result.outcome!=='known_response'||result.response?.kind!=='tool_result'||result.response.isError)throw Error('unavailable');
        const value=JSON.parse(result.response.structuredJson||result.response.textBlocks.map(b=>b.text).join(''));
        if(value.state!=='connected') { status(value.state==='pending'?'请在砚藏 PC 中允许首次连接':value.state==='denied'?'砚藏 PC 尚未允许此连接':'等待砚藏 PC'); return; }
        const parsed=value.credentials;
        if(!parsed||!Number.isInteger(parsed.port)||parsed.port!==18770||!/^[a-f0-9]{32}$/.test(parsed.sessionId)||!/^[a-f0-9]{64}$/.test(parsed.capability))throw Error('invalid_response');
        await checked(host().api.mcp.tools.setPermission({registrationId:localRegistration,nativeName:TOOL,permission:'allow'}));
        active();connectionGeneration++;operationGeneration++;
        connection={...parsed,reportAutoReceive:value.supportsAutoReceiveSignal===true,reportResources:value.supportsResources===true,
            reportExtraResources:value.supportsExtraResources===true};
        pairedConnection=connection;stopped=false;ready=true;reconnectDelay=1500;
        status('已连接砚藏 PC');schedulePoll();
    } catch {
        if(attempt!==pairGeneration){if(created&&localRegistration)await forgetRegistration(localRegistration).catch(()=>{});return;}
        connection=null;ready=false;status('等待砚藏 PC，后台自动重连');reconnectDelay=Math.min(15000,Math.round(reconnectDelay*1.5));
    } finally {
        if(pairCallId===execution)pairCallId=null;
        if(attempt!==pairGeneration&&execution)await host().invoke.safeInvoke('cancel_legacy_mcp_tool_call',{dto:{executionCallId:execution}}).catch(()=>{});
        if(attempt===pairGeneration){connecting=false;clearTimeout(reconnectTimer);if(enabled&&!ready)reconnectTimer=setTimeout(pairPc,reconnectDelay);}
    }
}
async function taskFor(direction) {
    const info = await call('status');
    if (!info.task || info.task.direction !== direction || !/^[a-f0-9]{32}$/.test(info.task.operationId)) throw new Error('no_task');
    return info.task;
}
async function receive(task, scope, generation) {
    const active = () => {
        requireCurrent(scope);
        if (stopped || generation !== operationGeneration) throw new Error('cancelled');
    };
    if (!/^[a-f0-9]{32}$/.test(task.operationId)) throw new Error('invalid_response');
    if (!Number.isInteger(task.bytes) || task.bytes < 8 || task.bytes > MAX_CARD || task.chunkBytes !== CHUNK) throw new Error('invalid_response');
    const parts = [];
    const total = Math.ceil(task.bytes / CHUNK);
    for (let index = 0; index < total; index++) {
        active();
        const part = await call('get', { operationId: task.operationId, index });
        active();
        const bytes = Uint8Array.from(atob(part.chunk), c => c.charCodeAt(0));
        if (part.index !== index || bytes.length !== Math.min(CHUNK, task.bytes - index * CHUNK)) throw new Error('invalid_response');
        parts.push(bytes); status(`正在接收 ${index + 1} / ${total}`);
    }
    const body = new FormData();
    body.set('avatar', new File(parts, 'yancang-character.png', { type: 'image/png' }));
    body.set('file_type', 'png');
    const headers = await requestHeaders(); delete headers['Content-Type'];
    active();
    const begun = await call('beginBusiness', { operationId: task.operationId });
    active();
    if (begun.accepted !== true) throw new Error('unknown');
    // A dispatched business import must never be automatically retried.
    status('正在导入角色卡…');
    let result;
    try {
        const response = await dRun('business', () => fetch('/api/characters/import', { method: 'POST', headers, body }));
        if (!response.ok) throw new Error('unknown');
        result = await response.json();
        if (!result.file_name || result.replaced !== false) throw new Error('unknown');
    } catch { throw new Error('unknown'); }
    active();
    const post = result.post_import;
    const attachedWarning = !!post && (post.has_agent_profiles === true || post.has_agent_skills === true);
    const receipt = { operationId: task.operationId, receipt: true, attachedWarning: !!attachedWarning };
    const finish = async () => {
        if ((await call('finish', receipt)).complete !== true) throw new Error('invalid_response');
    };
    try {
        try { await finish(); }
        catch { active(); await finish(); }
    }
    catch {
        active();
        // TT has the card. Mark an outstanding PC operation unknown if still reachable.
        await call('cancel', { operationId: task.operationId }).catch(() => {});
        active();
        status('角色已导入TT，砚藏回执未确认；请勿重复发送');
        await refreshCharacters(scope);
        return;
    }
    active();
    status(attachedWarning ? '角色已导入，附带资料请查看TT提示' : '已导入 TauriTavern');
    await refreshCharacters(scope);
}
async function send() {
    const task = await taskFor('from_tt');
    if (task.entryId) throw new Error('selected_batch');
    const context = window.SillyTavern?.getContext?.();
    const id = context?.characterId;
    const character = id !== undefined && id !== null && id !== '' ? context.characters?.[id] : null;
    if (!character?.avatar || context.groupId) throw new Error('select_character');
    const avatar = character.avatar;
    if (!window.confirm(`发送「${String(character.name || '当前角色').slice(0, 120)}」至砚藏预览？`)) return;
    await exportSelected(task, avatar);
    currentTask = null;
    status('已接收，请返回砚藏完成导入预览');
}

async function exportSelected(task, avatar) {
    const generation = operationGeneration;
    status('正在准备所选角色卡，请等待发送完成后返回砚藏');
    const response = await fetch('/api/characters/export', { method: 'POST', headers: await requestHeaders(),
        body: JSON.stringify({ avatar_url: avatar, format: 'png' }) });
    if (!response.ok) throw new Error('export_failed');
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length < 8 || bytes.length > MAX_CARD) throw new Error('size_limit');
    if (![137,80,78,71,13,10,26,10].every((value,index) => bytes[index] === value)) throw new Error('export_failed');
    const total = Math.ceil(bytes.length / CHUNK);
    for (let index = 0; index < total; index++) {
        if (stopped || generation !== operationGeneration) throw new Error('cancelled');
        const chunk = bytes.subarray(index * CHUNK, (index + 1) * CHUNK);
        await call('put', { operationId: task.operationId, index, bytes: chunk.length, total: bytes.length,
            chunk: encode(chunk) });
        status(`正在发送 ${index + 1} / ${total}`);
    }
    if (generation !== operationGeneration) throw new Error('cancelled');
    return await call('finish', { operationId: task.operationId });

}
async function refreshCharacters(scope = captureConnection()) {
    try {
        await (await import('../../../../script.js')).getCharacters();
        if (!isCurrent(scope)) return;
        refreshNeeded = false;
        panel.querySelector('[data-action="refresh"]').hidden = true;
    } catch {
        if (!isCurrent(scope)) return;
        refreshNeeded = true;
        panel.querySelector('[data-action="refresh"]').hidden = false;
        status('已导入，角色列表刷新未完成；可仅刷新列表');
    }
}
function schedulePoll() {
    clearTimeout(pollTimer);
    if (!enabled) return;
    if (connection && !stopped) pollTimer = setTimeout(poll, 1200);
    else if (!connecting) { clearTimeout(reconnectTimer);reconnectTimer=setTimeout(pairPc,reconnectDelay); }
}
async function thumbnail(id) {
    const scope = captureConnection();
    let encoded = '';
    const character = entries.get(id);
    if (character) try {
        const mod = await import('../../../../script.js');
        const image = new Image(); image.src = mod.getThumbnailUrl('avatar', character.avatar);
        await Promise.race([image.decode(), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000))]);
        const canvas = document.createElement('canvas');
        const scale = Math.min(1, 128 / Math.max(image.naturalWidth, image.naturalHeight));
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale)); canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
        canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
        const data = canvas.toDataURL('image/jpeg', 0.75).split(',')[1];
        if (data.length <= 87384) encoded = data;
    } catch { /* A thumbnail failure never changes card selection or reads a full PNG. */ }
    requireCurrent(scope);
    await call('thumbnail', { entryId: id, chunk: encoded });
}
async function publishCatalog(request) {
    const scope = captureConnection();
    const response = await fetch('/api/characters/all', { method: 'POST', headers: await requestHeaders(), body: '{}' });
    if (!response.ok) throw new Error('catalog_failed');
    const list = await response.json(); requireCurrent(scope); if (!Array.isArray(list)) throw new Error('catalog_failed');
    entries = new Map();
    for (const value of list) if (typeof value.avatar === 'string' && value.avatar && entries.size < 100000) {
        const id = crypto.randomUUID().replaceAll('-', ''); entries.set(id, { avatar: value.avatar, name: String(value.name || '角色卡').slice(0, 120) });
    }
    const rows = [...entries].map(([id, value]) => ({ id, name: value.name }));
    for (let offset = 0; offset < Math.max(1, rows.length); offset += 24)
        await call('catalog', { requestId: request, index: Math.floor(offset / 24), entries: rows.slice(offset, offset + 24), done: offset + 24 >= rows.length });
    requireCurrent(scope); catalogRequest = request; status('角色列表已就绪，可返回砚藏选择');
}
let lastResource = '';
async function transferResource(job, scope) {
    const maximum = 25 * 1024 * 1024;
    if (lastResource === job.operationId || job.started) return;
    lastResource = job.operationId;
    const { operationId, total, chunkBytes } = job;
    let writing = false;
    const request = async (path, data, cap, { image = false, form = null, get = false, plain = false, missing = false } = {}) => {
        requireCurrent(scope);
        const headers = new Headers(await requestHeaders());
        if (form) headers.delete('Content-Type');
        requireCurrent(scope);
        const response = await fetch(path, {
            method: image || get ? 'GET' : 'POST', headers,
            ...(image || get ? {} : { body: form || JSON.stringify(data) }),
        });
        requireCurrent(scope);
        if ((image || missing) && response.status === 404) return null;
        if ([404,405].includes(response.status)) throw Object.assign(new Error('unsupported'), { code:'UNSUPPORTED' });
        if (!response.ok) throw Error('invalid');
        const reader = response.body?.getReader();
        if (!reader) throw Error('invalid');
        const output = [];
        let bytes = 0;
        try {
            for (;;) {
                const step = await reader.read();
                requireCurrent(scope);
                if (step.done) break;
                bytes += step.value.length;
                if (bytes > cap) throw Error('size_limit');
                output.push(step.value);
            }
        } catch (error) { await reader.cancel().catch(() => {}); throw error; }
        const all = new Uint8Array(bytes);
        let offset = 0;
        for (const part of output) { all.set(part,offset); offset += part.length; }
        if(image)return all;
        const value=new TextDecoder('utf-8',{fatal:true}).decode(all);
        return plain ? value : JSON.parse(value);
    };
    const decode = value => Uint8Array.from(atob(value), char => char.charCodeAt(0));
    try {
        if (!Number.isSafeInteger(total) || total <= 0 || total > maximum ||
            !Number.isSafeInteger(chunkBytes) || chunkBytes <= 0 || chunkBytes > 128*1024) throw Error('size_limit');
        const input = new Uint8Array(total);
        for (let offset = 0, index = 0; offset < total; index++) {
            const answer = await call('resourceGet',{operationId,index});
            const bytes = decode(answer.chunk);
            requireCurrent(scope);
            if (answer.index !== index || bytes.length !== Math.min(chunkBytes,total-offset)) throw Error('invalid');
            input.set(bytes,offset); offset += bytes.length;
        }
        const { executeResource } = await import('./resource-transfer.mjs');
        const hostRequest = {
            id: () => crypto.randomUUID(),
            namesSavedPresets: true,
            encode, decode,
            post: (path,body,cap) => request(path,body,cap),
            avatar: (path,cap) => request(path,null,cap,{image:true}),
            get: (path,cap,options) => request(path,null,cap,{get:true,...options}),
            importChat(role,name,user,jsonl) {
                const form=new FormData();
                form.append('file_type','jsonl');
                form.append('avatar_url',role);
                form.append('character_name',name);
                form.append('user_name',user);
                form.append('avatar',new Blob([jsonl],{type:'application/jsonl'}),'source.jsonl');
                return request('/api/chats/import',null,65536,{form});
            },
            saveQuickReply: tree => request('/api/quick-replies/save',tree,65536,{plain:true}),
            uploadAvatar: (key,bytes,mime) => {
                const form = new FormData();
                form.append('overwrite_name',key);
                form.append('avatar',new Blob([bytes],{type:mime}),mime === 'image/png' ? 'source.png' : 'source.jpg');
                return request('/api/avatars/upload',null,65536,{form});
            },
            async installPersona(key,name,description) {
                const { initPersona, getUserAvatars } = await import('../../../personas.js');
                const { saveSettings } = await import('../../../../script.js');
                requireCurrent(scope);
                if (typeof initPersona !== 'function' || typeof saveSettings !== 'function') throw Error('unsupported');
                await initPersona(key,name,description,'');
                await saveSettings();
                await getUserAvatars(true);
            },
            async beginWrite() {
                requireCurrent(scope);
                if (!(await call('resourceStart',{operationId})).accepted) throw Error('cancelled');
                requireCurrent(scope); writing = true;
            },
        };
        const value = await executeResource(hostRequest,JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(input)));
        const bytes = new TextEncoder().encode(JSON.stringify(value));
        if (bytes.length > maximum) throw Error('size_limit');
        for (let offset = 0, index = 0; offset < bytes.length; offset += chunkBytes, index++) {
            requireCurrent(scope);
            const part = bytes.subarray(offset,offset+chunkBytes);
            await call('resourcePut',{operationId,index,total:bytes.length,bytes:part.length,chunk:encode(part)});
        }
        await call('resourceDone',{operationId});
    } catch (error) {
        if (isCurrent(scope)) {
            const resourceError = error.code === 'UNSUPPORTED' ? 'UNSUPPORTED' : writing ? 'UNKNOWN' : 'INVALID';
            await call('resourceError',{operationId,resourceError}).catch(() => {});
        }
    }
}
async function poll() {
    if (polling || busy || !connection || stopped) { schedulePoll(); return; }
    polling = true;
    const scope = captureConnection();
    const generation = operationGeneration;
    try {
        await checkBridge(); requireCurrent(scope);
        const remaining = Math.max(0, Math.ceil((connection.expiresAt - Date.now()) / 1000));
        panel.querySelector('[data-time]').textContent = '';
        const info = await call('status'); requireCurrent(scope);
        if (stopped || generation !== operationGeneration) return;
        if (info.resource && pairedConnection === scope.value) await transferResource(info.resource,scope);
        if (info.catalogRequest && info.catalogRequest !== catalogRequest) await publishCatalog(info.catalogRequest);
        requireCurrent(scope);
        const task = info.task;
        dEvent('task_visible', { kind: task?.direction || 'none', hasTask: !!task, businessStarted: task?.businessStarted === true, sameTask: !!task && diagnosticLastTask === task.operationId });
        if (task) diagnosticLastTask = task.operationId;
        currentTask = task || null; updatePanel();
        const pending = panel.querySelector('[data-pending]');
        if (task?.direction === 'to_tt') {
            pending.textContent = task.businessStarted ? '已发出导入请求，等待结果' : `接收：${String(task.name || '角色卡').slice(0, 120)}`;
            if (ready && !stopped && generation === operationGeneration && pairedConnection === scope.value) {
                if (task.operationId === lastReceiveOperation && receiveCleanupGeneration !== scope.generation) {
                    // Resume cleanup on a new connection without rereading the card.
                    receiveCleanupGeneration = scope.generation;
                    const cancelled = await call('cancel', { operationId: task.operationId }).catch(() => null);
                    if (!isCurrent(scope) || generation !== operationGeneration) return;
                    if (cancelled?.cancelled) currentTask = null;
                    status(task.businessStarted ? errors.unknown : '本次角色卡接收未完成');
                } else if (task.businessStarted === false && task.operationId !== lastReceiveOperation) {
                    lastReceiveOperation = task.operationId;
                    receiveCleanupGeneration = -1;
                    try { await receive(task, scope, generation); }
                    catch (error) {
                        if (!isCurrent(scope) || generation !== operationGeneration) return;
                        if (error?.message === 'cancelled') { currentTask = null; updatePanel(); return; }
                        if (error?.message === 'proxy_enabled' || error?.message === 'expired') throw error;
                        // A partially read card cannot restart at chunk zero. End only this operation.
                        receiveCleanupGeneration = scope.generation;
                        await call('cancel', { operationId: task.operationId });
                        if (!isCurrent(scope) || generation !== operationGeneration) return;
                        currentTask = null;
                        status(errors[error?.message] || '本次角色卡接收失败');
                    }
                }
            }
        } else pending.textContent = '';
        if (task?.direction === 'from_tt' && task.entryId) {
            const selected = entries.get(task.entryId);
            if (!selected) await call('itemFailed', { operationId: task.operationId });
            else {
                try { const result = await exportSelected(task, selected.avatar); if (result.batchComplete) { currentTask = null; status('已读取，请返回砚藏完成导入预览'); } }
                catch (error) {
                    if (error?.message === 'export_failed' || error?.message === 'size_limit') await call('itemFailed', { operationId: task.operationId });
                    else throw error;
                }
            }
        }
        // Decoration must not hold the task polling loop or end a valid connection.
        if (!task && !thumbnailBusy && Array.isArray(info.thumbnails) && info.thumbnails.length) {
            thumbnailBusy = true;
            void thumbnail(info.thumbnails[0]).catch(() => {}).finally(() => { thumbnailBusy = false; });
        }
    } catch (error) {
        if (!isCurrent(scope)) return;
        if (error?.message === 'bridge_offline') {
            void disconnect(false);
            status('等待砚藏 PC，后台自动重连');
            schedulePoll();
            return;
        }
        status(errors[error?.message] || 'TT通信暂时中断，原码有效期内可重新连接');
        if (error?.message === 'cancelled') { currentTask = null; stopped = false; updatePanel(); }
        else if (error?.message === 'expired' || error?.message === 'proxy_enabled') await disconnect();
        else { await disconnect(false); clearTimeout(reconnectTimer);reconnectTimer=setTimeout(pairPc,reconnectDelay); }
    } finally { if (isCurrent(scope)) { polling = false; schedulePoll(); } }
}
window.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') schedulePoll(); });
const errors = {
    selected_batch: '角色已在砚藏选定，将按所选项目读取',
    rejected: '请求未被接受，请确认砚藏和配套扩展均已更新、本次连接仍有效',
    proxy_enabled: 'TT请求代理已开启，本次连接停止；请自行核对代理设置',
    invalid_code: '连接码无效或已过期，请从砚藏重新复制',
    expired: '连接已结束，请重新连接', no_task: '请先在砚藏发起对应的单卡发送或导入',
    select_character: '请先在TT正常选择一张角色卡', cancelled: '已取消传输',
    unknown: '上次发送结果未确认，不会自动重发；可主动开始新操作',
    permission_or_connection: 'TT通信暂时中断，原码有效期内可重新连接',
    invalid_response: '联动响应无法识别，连接已结束；请更新两端后重试',
    size_limit: '角色卡超过本次传输上限', export_failed: 'TT未能导出该角色卡',
    host_unavailable: '需要官方 TauriTavern 2.3.0 的联动能力',
};
panel.addEventListener('click', async event => {
    const action = event.target.closest('[data-action]')?.dataset.action;
    if (!action) return;
    if (action === 'disconnect' || action === 'connect') {
        const activate = action === 'connect';
        if (enabled === activate) return;
        enabled = activate;
        if (!activate) void disconnect(false);
        status(activate ? '等待砚藏 PC，后台自动重连' : 'PC 联动已关闭');
        const module=await settingsModule();
        module.extension_settings[ENABLED_KEY]=enabled;
        (await import('../../../../script.js')).saveSettingsDebounced();
        if (activate && enabled) { reconnectDelay=1500; await pairPc(); }
        return;
    }
    if (action === 'cancel') {
        const scope = captureConnection();
        operationGeneration++;
        stopped = true;
        try {
            const task = (await call('status')).task;
            requireCurrent(scope);
            if (task) await call('cancel', { operationId: task.operationId });
            requireCurrent(scope);
            currentTask = null;
            status(task?.businessStarted ? '上次发送结果未确认，不会自动重发；可主动开始新操作' : '本次操作已取消，原连接仍有效');
        } catch { if (isCurrent(scope)) status('取消结果未确认，不会自动重发；可返回砚藏开始新操作'); }
        finally { if (isCurrent(scope)) { stopped = false; updatePanel(); schedulePoll(); } }
        return;
    }
    if (busy || polling) { dEvent('busy_guard'); status(connecting ? '正在连接砚藏…' : '正在处理本次任务，请稍候'); return; }
    const actionToken = ++actionGeneration;
    busy = true; stopped = false; updatePanel();
    try { if (action === 'send') await send(); else if (action === 'refresh') await refreshCharacters(); }
    catch (error) {
        if (actionToken !== actionGeneration || error?.message === 'stale_connection') return;
        status(errors[error?.message] || '连接或传输未完成，请检查连接与权限后重试');
        if (error?.message === 'proxy_enabled') await disconnect(ready, false);
    } finally { if (actionToken === actionGeneration) { busy = false; currentTask = null; updatePanel(); schedulePoll(); } }
});
jQuery(async () => {
    const container = document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings');
    if (!container) return;
    container.append(panel);
    try { diagnostic = (await import('./diagnostic.js')).attachDiagnostic(panel); } catch { /* Diagnostic failure must not alter business. */ }
    await pairPc();
});
window.addEventListener('pagehide', () => { void disconnect(); });
