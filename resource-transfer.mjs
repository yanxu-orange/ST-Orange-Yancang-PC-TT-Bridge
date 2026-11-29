const MiB = 1024 ** 2;
const OBJECT_LIMIT = 8 * MiB;
const IMAGE_LIMIT = 16 * MiB;
const SETTINGS_LIMIT = 64 * MiB;
const CHAT_LIMIT = 8 * MiB;
const safeLeaf = value => typeof value === 'string' && value.length <= 260 && !!value.trim() &&
    !/[\\/\x00-\x1f\x7f]/u.test(value) && value !== '.' && value !== '..';
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const fail = (message, code = 'INVALID') => Object.assign(new Error(message), { code });
const check = (value, message) => { if (!value) throw fail(message || '酒馆返回了无法识别的资料。'); };
const encoder = new TextEncoder();
const byteSize = value => encoder.encode(JSON.stringify(value)).length;
const text = (value, max) => typeof value === 'string' && value.length <= max;
const sensitive = new Set(['proxy','reverse_proxy','proxy_password','api_key','password','token','custom_headers','request_headers','custom_body']);
const cleanPreset = value => Array.isArray(value) ? value.map(cleanPreset) : !object(value) ? value :
    Object.fromEntries(Object.entries(value).filter(([key]) => !sensitive.has(key.toLowerCase())).map(([key, child]) => [key, cleanPreset(child)]));
const sameName = value => value.normalize('NFKC').trim().toLowerCase();
const rootPath = avatar => '/User%20Avatars/' + encodeURIComponent(avatar);
const imageMime = bytes => {
    if (bytes.length >= 8 && [137,80,78,71,13,10,26,10].every((value, index) => bytes[index] === value)) return 'image/png';
    if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
    return null;
};

function treeFor(kind, tree) {
    check(object(tree) && (kind === 'worldBook' ? object(tree.entries) :
        Array.isArray(tree.prompts) && tree.prompts.every(object) && Array.isArray(tree.prompt_order) && tree.prompt_order.every(object)),
        kind === 'worldBook' ? '来源世界书缺少有效条目。' : '仅支持聊天补全预设。');
    check(byteSize(tree) <= OBJECT_LIMIT, '选中的 JSON 超过 8 MiB。');
    return kind === 'preset' ? cleanPreset(tree) : tree;
}
const hostSettings = async host => {
    const result = await host.post('/api/settings/get', {}, SETTINGS_LIMIT);
    check(object(result));
    return result;
};
const rowsForPreset = response => {
    const { openai_setting_names: names, openai_settings: values } = response;
    if (names === undefined && values === undefined) throw fail('此酒馆未提供聊天补全预设列表。', 'UNSUPPORTED');
    check(Array.isArray(names) && Array.isArray(values) && names.length === values.length && names.length <= 10000);
    return names.flatMap((name, index) => safeLeaf(name) ? [{ key:name, name, value:values[index] }] : []);
};
function readSettings(response, parse = JSON.parse) {
    check(typeof response.settings === 'string');
    const settings = parse(response.settings);
    check(object(settings) && object(settings.power_user) && object(settings.power_user.personas) &&
        object(settings.power_user.persona_descriptions), '酒馆没有可用的人设目录。');
    return settings;
}
function personaRows(settings) {
    const { personas, persona_descriptions: descriptions } = settings.power_user;
    return Object.entries(personas).flatMap(([key,name]) => safeLeaf(key) && text(name,256) && name.trim()
        ? [{ key,name,description: text(descriptions[key]?.description,1000000) ? descriptions[key].description : '' }] : []);
}
async function worldRows(host) {
    let result;
    try { result = await host.post('/api/worldinfo/list',{},OBJECT_LIMIT); }
    catch (error) {
        if (error.code !== 'UNSUPPORTED') throw error;
        result = (await hostSettings(host)).world_names;
        if (!Array.isArray(result)) throw fail('此酒馆未提供世界书列表。', 'UNSUPPORTED');
    }
    check(Array.isArray(result) && result.length <= 10000);
    return result.flatMap(row => {
        const key = typeof row === 'string' ? row : row?.file_id ?? row?.name;
        const name = text(row?.name,256) && row.name.trim() ? row.name : key;
        return safeLeaf(key) ? [{key,name}] : [];
    });
}
function publicRows(rows) {
    const keys = new Set();
    return rows.map(({key,name}) => {
        check(!keys.has(key), '酒馆返回了重复的资料身份。');
        keys.add(key);
        return {key,name};
    });
}
async function getRows(host, kind) {
    if (kind === 'worldBook') return worldRows(host);
    const settings = await hostSettings(host);
    if (kind === 'quickReply') {
        if (!Array.isArray(settings.quickReplyPresets))
            throw fail('此酒馆未提供快速回复列表。','UNSUPPORTED');
        return settings.quickReplyPresets.flatMap(tree =>
            object(tree) && safeLeaf(tree.name) && Array.isArray(tree.qrList) ? [{ key:tree.name,name:tree.name,value:tree }] : []);
    }
    return kind === 'preset' ? rowsForPreset(settings) : personaRows(readSettings(settings));
}

async function fetchOne(host, kind, row) {
    if (kind === 'worldBook') return { name:row.name, tree:treeFor(kind,await host.post('/api/worldinfo/get',{name:row.key},OBJECT_LIMIT)) };
    if (kind === 'preset') return { name:row.name, tree:treeFor(kind,typeof row.value === 'string' ? JSON.parse(row.value) : row.value) };
    if (kind === 'quickReply') {
        check(byteSize(row.value) <= OBJECT_LIMIT,'选中的 JSON 超过 8 MiB。');
        return {name:row.name,tree:row.value};
    }
    const bytes = await host.avatar(rootPath(row.key),IMAGE_LIMIT);
    const mime = bytes ? imageMime(bytes) : null;
    if (bytes && !mime) throw fail('此人设头像不是受支持的 PNG 或 JPEG。');
    return { name:row.name, description:row.description, avatar:bytes ? { name:row.key, mime, data:host.encode(bytes) } : null };
}
function fileLabel(value) {
    const cleaned = value.replace(/[<>:"/\\|?*\x00-\x1f\x7f]/gu,'_').replace(/[. ]+$/u,'').trim();
    let stem = '';
    for (const char of cleaned) {
        if (encoder.encode(stem+char).length > 140) break;
        stem += char;
    }
    return stem || '砚藏资料';
}
function pickName(host, names, wanted) {
    const raw = fileLabel(wanted);
    const stem = /^(?:con|aux|nul|prn|com[1-9]|lpt[1-9])(?:[.]|$)/iu.test(raw) ? '砚藏 ' + raw : raw;
    const used = new Set(names.map(sameName));
    if (!used.has(sameName(stem))) return stem;
    return stem + '（砚藏 ' + host.id().slice(0,8) + '）';
}
const stable = value => Array.isArray(value) ? '['+value.map(stable).join(',')+']' : object(value) ?
    '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+stable(value[key])).join(',')+'}' : JSON.stringify(value);

async function characterRows(host) {
    const rows=await host.post('/api/characters/all',{},SETTINGS_LIMIT);
    check(Array.isArray(rows) && rows.length<=10000);
    const allowed=rows.filter(row=>safeLeaf(row?.avatar) && /\.png$/iu.test(row.avatar) && text(row.name,256) && row.name.trim());
    const counts=new Map();
    for(const {name} of allowed) counts.set(name,(counts.get(name)||0)+1);
    return allowed.map(({avatar,name})=>({key:avatar,name:counts.get(name)>1 ? (name+' · '+avatar).slice(0,260) : name}));
}

async function chatRows(host, avatar) {
    const rows=await host.post('/api/characters/chats',{avatar_url:avatar,simple:true},OBJECT_LIMIT);
    if(rows?.error===true) return [];
    check(Array.isArray(rows) && rows.length<=10000);
    return rows.filter(row=>safeLeaf(row?.file_name) && /\.jsonl$/iu.test(row.file_name))
        .map(row=>({key:row.file_name,name:row.file_name.slice(0,-6)}));
}

function chatData(value) {
    check(typeof value==='string' && value.trim() && encoder.encode(value).length<=CHAT_LIMIT,
        '每条聊天支持最多 8 MiB 的 JSONL。');
    const lines=value.split(/\r\n|\n|\r/u).filter(line=>line.trim());
    const records=lines.map(line=>JSON.parse(line.replace(/^\uFEFF/u,'')));
    check(records.length>1 && records.every(object) &&
        Object.keys(records[0]).some(key=>['user_name','name','chat_metadata'].includes(key)), '请选择含聊天头和消息的酒馆 JSONL。');
    return {header:records[0],lines};
}

async function getChat(host, avatar, file) {
    const result=await host.post('/api/chats/export',{avatar_url:avatar,file,is_group:false,format:'jsonl',exportfilename:file},SETTINGS_LIMIT);
    chatData(result?.result);
    return result.result;
}

async function executeChat(host,{verb, role,keys,source}) {
    const characters=await characterRows(host);
    if(verb==='list') return {rows:publicRows(characters)};
    check(characters.some(row=>row.key===role),'酒馆角色已变化，请重新选择。');
    const rows=await chatRows(host,role);
    if(verb==='children')return {rows:publicRows(rows)};
    if(verb==='read'){
        check(Array.isArray(keys) && keys.length>0 && keys.length<=24 && new Set(keys).size===keys.length &&
            keys.every(key=>rows.some(row=>row.key===key)));
        const selected=[];let total=0,failed=0;
        for(const key of keys){
            try {
                const jsonl=await getChat(host,role,key);
                total+=encoder.encode(JSON.stringify(jsonl)).length;
                check(total<=20*MiB,'本批聊天过大，请分次读取。');
                selected.push({name:rows.find(row=>row.key===key).name,key,jsonl});
            }catch(error){if(error.code==='UNSUPPORTED')throw error;failed++;}
        }
        return {rows:selected,failed};
    }
    check(verb==='send' && object(source) && text(source.name,256));
    const {header,lines}=chatData(source.jsonl);
    const prefix=fileLabel(source.name)+' Yancang-'+host.id();
    check(!rows.some(row=>sameName(row.key).startsWith(sameName(prefix))));
    await host.beginWrite();
    try{
        const result=await host.importChat(role,prefix,text(header.user_name,256) ? header.user_name : 'User',source.jsonl);
        const files=result?.fileNames;
        check(result.res===true && Array.isArray(files) && files.length===1 && safeLeaf(files[0]) &&
            files[0].startsWith(prefix+' - ') && /\.jsonl$/iu.test(files[0]) && !rows.some(row=>row.key===files[0]));
        const written=await getChat(host,role,files[0]);
        check(written===source.jsonl || stable(chatData(written).lines)===stable(lines));
        return {name:files[0].slice(0,-6),key:files[0]};
    }catch(error){if(error.code==='UNSUPPORTED')throw error;throw fail('酒馆聊天写入结果未确认，请先到酒馆查看。','UNKNOWN');}
}

async function sendQuickReply(host,source) {
    if(!host.saveQuickReply)throw fail('此酒馆未提供快速回复保存接口。','UNSUPPORTED');
    const rows=await getRows(host,'quickReply');
    const name=pickName(host,rows.map(row=>row.key),source.name);
    check(!rows.some(row=>sameName(row.key)===sameName(name)) && object(source.tree) && Array.isArray(source.tree.qrList) &&
        byteSize(source.tree)<=OBJECT_LIMIT);
    const tree={...source.tree,name};
    await host.beginWrite();
    try{
        await host.saveQuickReply(tree);
        const saved=(await getRows(host,'quickReply')).find(row=>row.key===name);
        check(saved && stable(saved.value)===stable(tree));
        return {name,key:name};
    }catch(error){if(error.code==='UNSUPPORTED')throw error;throw fail('酒馆快速回复写入结果未确认，请先到酒馆查看。','UNKNOWN');}
}

async function extensionRows(host) {
    const found=await host.get('/api/extensions/discover',OBJECT_LIMIT);
    check(Array.isArray(found) && found.length<=10000);
    const ids=new Map();
    for(const {type,name} of found){
        if(!['global','local'].includes(type) || typeof name!=='string' || !name.startsWith('third-party/'))continue;
        const key=name.slice(12);
        if(!safeLeaf(key))continue;
        if(!ids.has(key)||type==='local')ids.set(key,type);
    }
    const rows=[];
    for(const key of ids.keys()){
        const file='/scripts/extensions/third-party/'+encodeURIComponent(key)+'/manifest.json';
        const raw=await host.get(file,65536,{missing:true,plain:true}).catch(()=>null);
        let name=key;
        try{const info=JSON.parse(raw);if(text(info?.display_name,256)&&info.display_name.trim())name=info.display_name;}catch{}
        rows.push({key,name});
    }
    return rows;
}

function remoteLink(raw) {
    if(typeof raw!=='string')return '';
    let section='', source='';
    for(const line of raw.split(/\r?\n/u)){
        if(/^\s*\[/u.test(line)){section=line.trim(); continue;}
        if(!/^\[remote\s+"origin"\]$/iu.test(section))continue;
        const url=line.match(/^\s*url\s*=\s*(\S+)\s*$/iu);
        if(!url)continue;
        if(source)return '';
        source=url[1];
    }
    try{
        const url=new URL(source);
        return ['http:','https:'].includes(url.protocol)&&!url.username&&!url.password&&!url.search&&!url.hash &&
            url.hostname && source.length<=2048 ? source : '';
    }catch{return '';}
}

async function executeMaterial(host,{verb,keys}){
    const rows=await extensionRows(host);
    if(verb==='list')return {rows:publicRows(rows)};
    check(verb==='read' && Array.isArray(keys) && keys.length>0 && keys.length<=24 && new Set(keys).size===keys.length &&
        keys.every(key=>rows.some(row=>row.key===key)));
    return {rows:await Promise.all(keys.map(async key=>{
        const file='/scripts/extensions/third-party/'+encodeURIComponent(key)+'/.git/config';
        const config=await host.get(file,65536,{missing:true,plain:true}).catch(()=>null);
        return {name:rows.find(row=>row.key===key).name,source:remoteLink(config)};
    })),failed:0};
}

async function sendPersona(host, source) {
    if (!source.avatar) throw fail('请先为当前人设保存头像，再发送到酒馆。');
    const bytes = host.decode(source.avatar.data);
    check(bytes.length > 0 && bytes.length <= IMAGE_LIMIT && imageMime(bytes) === source.avatar.mime, '人设头像无效。');
    check(text(source.description,1000000), '人设描述超出范围。');
    const key = 'yancang-' + host.id() + '.png';
    const names = await host.post('/api/avatars/get',{},OBJECT_LIMIT);
    const before = readSettings(await hostSettings(host));
    check(Array.isArray(names) && !names.includes(key) && !Object.hasOwn(before.power_user.personas,key) &&
        !Object.hasOwn(before.power_user.persona_descriptions,key),'酒馆人设名称发生冲突，请重新操作。');
    let started = false;
    try {
        await host.beginWrite();
        started = true;
        const upload = await host.uploadAvatar(key,bytes,source.avatar.mime);
        check(upload?.path === key);
        let expected = null;
        if (host.installPersona) await host.installPersona(key,source.name,source.description);
        else {
            const latest = await hostSettings(host);
            const settings = readSettings(latest, host.parseSettings);
            const { personas, persona_descriptions: descriptions } = settings.power_user;
            check(!Object.hasOwn(personas,key) && !Object.hasOwn(descriptions,key));
            personas[key] = source.name;
            descriptions[key] = {description:source.description,position:0,depth:2,role:0,lorebook:'',title:''};
            check(byteSize(settings)<SETTINGS_LIMIT);
            // SillyTavern saves a complete settings snapshot. Re-read immediately before writing
            // and preserve every unrelated value in the last snapshot.
            check((await hostSettings(host)).settings === latest.settings, '酒馆设置正在修改。');
            check((await host.post('/api/settings/save',settings,65536))?.result === 'ok');
            expected = settings;
        }
        const again = readSettings(await hostSettings(host));
        check(again.power_user.personas[key] === source.name && again.power_user.persona_descriptions[key]?.description === source.description);
        if (expected) check(stable(again) === stable(expected));
        const newImage = await host.avatar(rootPath(key),IMAGE_LIMIT);
        check(newImage && imageMime(newImage));
        return {name:source.name,key};
    } catch (error) {
        if (!started) throw error;
        throw fail('酒馆可能已收到头像或人设，请先到酒馆确认。','UNKNOWN');
    }
}

async function sendJson(host,kind,source) {
    const tree = treeFor(kind,source.tree);
    const listed = await getRows(host,kind);
    const name = pickName(host,listed.map(row=>row.key),source.name);
    check(!listed.some(row=>sameName(row.key)===sameName(name)), '酒馆已有同名资料，请重新操作。');
    await host.beginWrite();
    try {
        const result = kind === 'worldBook' ? await host.post('/api/worldinfo/edit',{name,data:tree},65536) :
            await host.post('/api/presets/save',{apiId:'openai',name,preset:tree},65536);
        check(kind === 'worldBook' ? result?.ok === true : result?.name === name);
        const row = (await getRows(host,kind)).find(item=>item.key===name);
        const written = row && (await fetchOne(host,kind,row)).tree;
        const matches = written && stable(written) === stable(tree);
        // TauriTavern names a saved Chat Completion preset after its destination.
        const matchesRenamedPreset = written && host.namesSavedPresets &&
            kind === 'preset' && stable(written) === stable({ ...tree, name });
        check(matches || matchesRenamedPreset);
        return {name,key:name};
    } catch (error) {
        if (error.code === 'UNSUPPORTED') throw error;
        throw fail('酒馆写入结果未确认，请先到酒馆查看。','UNKNOWN');
    }
}

export async function executeResource(host, request) {
    check(object(request) && ['worldBook','preset','persona','chat','quickReply','material'].includes(request.kind) &&
        ['list','read','send','children'].includes(request.verb));
    const { kind, verb } = request;
    if(kind==='chat')return executeChat(host,request);
    if(kind==='material')return executeMaterial(host,request);
    check(verb!=='children');
    if (verb === 'list') return {rows:publicRows(await getRows(host,kind))};
    if (verb === 'send') {
        const source = request.source;
        check(object(source) && text(source.name,256) && !!source.name.trim());
        if(kind==='persona')return sendPersona(host,source);
        if(kind==='quickReply')return sendQuickReply(host,source);
        return sendJson(host,kind,source);
    }
    check(Array.isArray(request.keys) && request.keys.length > 0 && request.keys.length <= 24 &&
        new Set(request.keys).size === request.keys.length && request.keys.every(safeLeaf));
    const available = new Map((await getRows(host,kind)).map(row=>[row.key,row]));
    const rows=[]; let failed=0, total=0;
    for (const key of request.keys) {
        if (!available.has(key)) { failed++; continue; }
        try {
            const item = await fetchOne(host,kind,available.get(key));
            const bytes = byteSize(item);
            if (total + bytes > 24 * MiB) { failed++; continue; }
            total += bytes; rows.push(item);
        } catch (error) {
            if (error.code === 'CANCELLED' || error.code === 'UNSUPPORTED') throw error;
            failed++;
        }
    }
    if (!rows.length) throw fail('所选资料均未读取成功，请刷新目录后重试。');
    return {rows,failed};
}
