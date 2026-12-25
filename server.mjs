import http from 'node:http';
import {isStatusConversation} from './status-conversations.mjs';
import {applyAttention} from './attention.mjs';
import {cacheSlackProfiles} from './slack-profiles.mjs';
import {readFile,writeFile,mkdir,rename} from 'node:fs/promises';
import {randomBytes,timingSafeEqual,createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {mailAccounts,listMail,readMail,modifyMail,sendMail,validateMailSend,mailAttachment,checkMail,setMailEnabled} from './mail-provider.mjs';
import {ReadCache} from './read-cache.mjs';
import {ScheduledSend} from './scheduled-send.mjs';
import {NewChat} from './new-chat.mjs';
import {ArchiveService} from './archive-service.mjs';
import {TimelineSeed} from './timeline-seed.mjs';
import {Directory} from './directory.mjs';
import {phoneUnread} from './contacts.mjs';
import {matrixAction,closeMatrixWorker} from './matrix-transport.mjs';
import {conversationMatches,searchMessages} from './search.mjs';
import {connectionStates} from './connections.mjs';
import {avatarService} from './avatars.mjs';
import {downloadEmoji,downloadDiscordEmoji,downloadSlackEmoji} from './emoji-media.mjs';
import {applyLocalRules,rankInbox} from './importance.mjs';
import {bridgeCall,bridgeInfo,startBridgeLogin,submitBridgeLogin,loginState,guilds,enableGuild,discordRoomEmoji,discordRoomNicknames,discordReactionCounts} from './bridge-manager.mjs';

import {macMessages} from './macos-messages.mjs';
export const root=path.dirname(fileURLToPath(import.meta.url));
// A backend started before the desktop session may not inherit its bus address.
// The user bus has a stable runtime socket on systemd systems.
if (!process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.XDG_RUNTIME_DIR && process.getuid) {
 process.env.XDG_RUNTIME_DIR=`/run/user/${process.getuid()}`;
}
const run=promisify(execFile),port=Number(process.env.PORT||4789),dataDir=process.env.CHORD_DATA_DIR||path.join(root,'private'),file=path.join(dataDir,'config.json');
process.umask(0o077);await mkdir(dataDir,{recursive:true,mode:0o700});
let config=await readFile(file,'utf8').then(JSON.parse).catch(()=>({apiKey:randomBytes(32).toString('base64url')}));
if(!config.apiKey)config.apiKey=randomBytes(32).toString('base64url');await writeFile(file,JSON.stringify(config,null,2),{mode:0o600});
const namespace=createHash('sha256').update(JSON.stringify([config.matrixAccount?.homeserver,config.matrixAccount?.userId,config.matrixAccount?.deviceId,(config.mailAccounts||[]).map(a=>[a.id,a.email])])).digest('hex');
const archive=new ArchiveService(dataDir,config);
const readCache=new ReadCache(path.join(dataDir,'read-cache.sqlite'),{namespace,archive:archive.store});
archive.start();
const timelineSeed=new TimelineSeed(dataDir);
const directory=await Directory.open(dataDir,{blue:blueCached,config:()=>config});
function conversationIDsWithPriority(priority){
 return Object.keys(directory.book.data.conversations).filter(id=>directory.book.preference(id).priority===priority);
}
function hiddenDiscordServers(url){
 return new Set(url.searchParams.get('view')==='inbox'?url.searchParams.getAll('hideDiscordServer'):[]);
}
function inboxSource(url){
 const source=url.searchParams.get('source')||'all',workspace=/^slack:(T[A-Z0-9]+)$/i.exec(source)?.[1]?.toUpperCase();
 return {source:workspace?'slack':source,workspace};
}
function inboxMetadata(){return {slackWorkspaces:Object.fromEntries(directory.catalog.slackWorkspaces||[])}}
function queryKey(url){const q=new URLSearchParams(url.searchParams);q.delete('fresh');q.sort();return q.toString()}
const localMacMessages=process.platform==='darwin'&&process.env.CHORD_MACOS_LOCAL==='1';
const messagesEnabled=()=>config.messagesEnabled??(process.env.CHORD_MACOS_MESSAGES==='1');
const messagesPaused=()=>localMacMessages&&!messagesEnabled();
function blueCached(method,signature='',args=[]){
 if(messagesPaused())return blue(method,signature,args);
 return readCache.get('blue:'+method+':'+JSON.stringify(args),()=>blue(method,signature,args),{maxAge:method==='ListContacts'?3600000:5000})}
async function seedInbox(url){
 const {source,workspace}=inboxSource(url);if(url.searchParams.get('cursor'))return undefined;
 const query=(url.searchParams.get('query')||'').toLowerCase(),unread=url.searchParams.get('unread')==='true',server=url.searchParams.get('server');
 if(source.startsWith('mail:')&&query)return undefined;
 await directory.refresh();
 const previous=readCache.entries('inbox:');
 const known=new Map();for(const row of previous)for(const c of row.value.items||[])known.set(c.id,c);
 for(const c of await timelineSeed.chats()){
  const id='matrix:'+c.id;
  if(!known.has(id))known.set(id,{...c,id,remoteId:c.id,kind:'chat',source:c.accountID,title:c.title,preview:c.preview?.text||'',previewMessage:c.preview?.id&&c.preview.timestamp?c.preview:undefined,previewSenderName:c.preview?.senderName||'',previewSenderID:c.preview?.senderID,previewIsSender:c.preview?.isSender===true,unread:!!(c.unreadCount||c.isMarkedUnread),timestamp:c.lastActivity,direct:c.type==='single',participants:(c.participants?.items||[]).map(p=>p.id),canReply:!c.isReadOnly,canReact:!c.isReadOnly,canSend:!c.isReadOnly});
 }
 const view=url.searchParams.get('view')||'all',pinned=new Set(url.searchParams.getAll('pin'));
 const marked=view==='focus'?new Set(conversationIDsWithPriority('important')):null;
 const hiddenServers=hiddenDiscordServers(url);
 const candidates=[...known.values()].filter(c=>(!messagesPaused()||c.source!=='iphone')&&(c.source!=='discord'||!hiddenServers.has(directory.catalog.rooms.get(c.remoteId)?.serverID))&&(view!=='inbox'||directory.book.preference(c.id).priority!=='unimportant')&&(!marked||marked.has(c.id))&&!isStatusConversation(c,config.matrixAccount?.userId)&&(config.emailEnabled!==false||c.kind!=='email')&&!c.isArchived&&(source==='all'||c.source===source)&&(!workspace||directory.catalog.rooms.get(c.remoteId)?.workspaceID===workspace||c.accountKey==='slack:'+workspace)&&conversationMatches(c.title,query));
 candidates.sort((a,b)=>(Date.parse(b.timestamp)||0)-(Date.parse(a.timestamp)||0));
 let matrixCount=0;
 let items=candidates.filter(c=>!c.id.startsWith('matrix:')||matrixCount++<200||pinned.has(c.id)).map(c=>directory.enrichConversation(c));
 if(!items.length)return undefined;
 items=applyLocalRules(applyAttention(items,config.discordAttention),directory.book);
 if(unread)items=items.filter(c=>c.unread);if(server)items=items.filter(c=>c.source==='discord'&&(server==='all'||(server==='dm'?!c.serverID:c.serverID===server)));
 return {...rankInbox(items,directory.book,{view}),...inboxMetadata(),errors:[],cursors:{},hasMore:false};
}

async function cachedMessages(id,url){
 const c=parseConversation(id),key='messages:'+id+':'+queryKey(url);
 if(c.kind==='blueferry'&&messagesPaused())throw Object.assign(new Error('Messages is turned off'),{status:409});
 if(c.kind==='archive'){
  let before=null;
  if(url.searchParams.has('cursor')){try{before=JSON.parse(Buffer.from(url.searchParams.get('cursor'),'base64url').toString());if(!Number.isSafeInteger(before.at)||!Number.isSafeInteger(before.seq))throw new Error()}catch{throw Object.assign(new Error('Invalid archive cursor'),{status:400})}}
  const roots=url.searchParams.getAll('threadRoot');
  if(roots.length)return archive.store.threadPage(c.id,roots,before);
  return archive.store.page(c.id,{before,around:before?null:c.anchor,version:before?null:c.version});
 }
 const context={conversationID:c.threadRoot?'matrix:'+c.remote:id};
 return readCache.get(key,async()=>{await directory.refresh();const page=await conversation(id,url);page.items=await directory.enrichMessages(page.items||[],{source:c.kind==='mail'?'mail:'+c.account:c.kind==='blueferry'?'iphone':directory.catalog.rooms.get(c.remote)?.network,workspaceID:directory.catalog.rooms.get(c.remote)?.workspaceID});context.conversation=directory.conversations.get(id)||{source:c.kind==='mail'?'mail:'+c.account:c.kind==='blueferry'?'iphone':directory.catalog.rooms.get(c.remote)?.network};return page},{context,maxAge:c.kind==='mail'?15000:2000,fresh:url.searchParams.get('fresh')==='true',seed:!url.searchParams.has('cursor')?async()=>{const sourceFor=()=>c.kind==='mail'?'mail:'+c.account:c.kind==='blueferry'?'iphone':directory.catalog.rooms.get(c.remote)?.network;const local=archive.store.page(id);if(local.items.length){await directory.refresh();local.items=await directory.enrichMessages(local.items,{source:sourceFor(),workspaceID:directory.catalog.rooms.get(c.remote)?.workspaceID});return {...local,hasMore:false,oldestCursor:null}}const page=await timelineSeed.page(id);if(!page)return;page.items=await directory.enrichMessages(page.items,{source:timelineSeed.rooms.get(c.remote)?.accountID||sourceFor(),workspaceID:directory.catalog.rooms.get(c.remote)?.workspaceID});return page}:undefined});
}
async function addDiscordReactionCounts(id,page,fresh){
 const c=parseConversation(id);
 if(c.kind!=='matrix'||!page.items?.length)return page;
 await directory.refresh();
 if(directory.catalog.rooms.get(c.remote)?.network!=='discord')return page;
 const messages=[...new Set(page.items.map(m=>m.id).filter(id=>id?.startsWith('$')))].sort();
 if(!messages.length)return page;
 const key='discord-reaction-counts:'+c.remote+':'+createHash('sha256').update(JSON.stringify(messages)).digest('hex');
 try{
  const counts=await readCache.get(key,()=>discordReactionCounts(config,c.remote,messages),{maxAge:15000,fresh});
  return {...page,items:page.items.map(message=>{
   const summaries=counts[message.id];
   if(!Array.isArray(summaries))return message;
   const own=reaction=>reaction.participantName==='You'||directory.catalog.selfIds.has(reaction.participantID);
   const identity=key=>key?.startsWith('mxc://')?key:key?.replaceAll('\uFE0F','');
   const reactions=[];
   for(const summary of summaries){
    const matches=(message.reactions||[]).filter(reaction=>identity(reaction.reactionKey)===identity(summary.key));
    reactions.push(...matches.filter(reaction=>summary.mine||!own(reaction)).map(reaction=>({...reaction,reactionKey:summary.key})));
    if(summary.mine&&!matches.some(own))reactions.push({reactionKey:summary.key,participantName:'You',participantID:config.matrixAccount.userId});
   }
   return {...message,reactions,reactionCounts:summaries};
  })};
 }catch{return page}
}
const avatar=avatarService();
let connectionCache,connectionWork;
async function connections(force=false){
 if(!force&&connectionCache&&Date.now()-Date.parse(connectionCache.checkedAt)<30000)return connectionCache;
 if(connectionWork)return connectionWork;
 connectionWork=connectionStates({config,bridgeInfo,mailAccounts,checkMail,blue}).then(v=>connectionCache=v).finally(()=>{connectionWork=null});return connectionWork;
}
const discordEmojiMaxAge=5*60*1000;
function discordEmojiCatalog(roomID,serverID){
 return readCache.get('discord-room-catalog:'+(serverID||roomID),()=>discordRoomEmoji(config,roomID),{maxAge:discordEmojiMaxAge});
}
let lastDiscordEmojiWarm=0;
async function warmDiscordEmojiCatalogs(){
 if(Date.now()-lastDiscordEmojiWarm<discordEmojiMaxAge)return;
 lastDiscordEmojiWarm=Date.now();
 const info=await bridgeInfo(config,'discord');
 if(!(info.Discord||info.discord)?.connected)return;
 const servers=new Map();
 for(const [roomID,room] of directory.catalog.rooms){
  if(room.network==='discord'&&room.serverID)servers.set(room.serverID,roomID);
 }
 for(const [serverID,roomID] of servers)await discordEmojiCatalog(roomID,serverID).catch(()=>{});
}
function equal(a,b){const x=Buffer.from(a||''),y=Buffer.from(b||'');return x.length===y.length&&timingSafeEqual(x,y)}
async function input(req){let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>32*1024*1024)throw Object.assign(new Error('Request exceeds 32 MB'),{status:413})}try{return raw?JSON.parse(raw):{}}catch{throw Object.assign(new Error('Invalid JSON'),{status:400})}}
function json(res,value,status=200){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(value))}
export async function blue(method,signature='',args=[]){
 if(process.env.CHORD_TEST_TRANSPORT_URL)return method==='GetStatus'?{map:false}:[];
 // The Accounts toggle (messagesEnabled) wins over the --messages start flag.
 if(localMacMessages)return macMessages(method,args,{enabled:messagesEnabled()});
 const {stdout}=await run('busctl',['--user','--json=short','call','io.weirdware.BlueFerry','/io/weirdware/BlueFerry','io.weirdware.BlueFerry.Messages1',method,...(signature?[signature,...args.map(String)]:[])],{timeout:30000,maxBuffer:12*1024*1024});
 const data=JSON.parse(stdout).data,value=data?.[0];if(typeof value!=='string')return value;try{return JSON.parse(value)}catch{return value}
}
export function presentThreads(threads){return threads.map(t=>({...t,confirmation_token:t.is_group?[String(t.roster_warning_id||''),...[...new Set((t.recipients||[]).map(String).filter(Boolean))].sort()].join('\n'):''}))}
export async function matrix(endpoint,method='GET',body,identity){
 if(process.env.CHORD_TEST_TRANSPORT_URL){const r=await fetch(process.env.CHORD_TEST_TRANSPORT_URL+endpoint,{method,headers:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});const d=await r.json();if(!r.ok)throw Object.assign(new Error(d.error),{status:r.status});return d}
 if(!config.matrixAccount){if(endpoint==='/v1/accounts')return [];if(endpoint.startsWith('/v1/chats?'))return {items:[],hasMore:false};throw Object.assign(new Error('Start the local Chord runtime first.'),{status:503})}
 return matrixAction({config,dataDir},'request',endpoint,method,body,identity);
}
function phoneMessage(t,m,i){return {...m,id:m.handle||String(i),text:m.body,timestamp:m.timestamp,isSender:m.outgoing,senderID:m.address,senderName:m.sender||m.address||t.name,reactions:[],attachments:[]}}
function matrixRow(c){
 return {...c,id:'matrix:'+c.id,remoteId:c.id,kind:'chat',source:c.accountID,title:c.title,preview:c.preview?.text||c.network||'',previewMessage:c.preview?.id&&c.preview.timestamp?c.preview:undefined,previewSenderName:c.preview?.senderName||'',previewSenderID:c.preview?.senderID,previewIsSender:c.preview?.isSender===true,unread:!!(c.unreadCount||c.isMarkedUnread),timestamp:c.lastActivity,participants:(Array.isArray(c.participants)?c.participants:(c.participants?.items||[])).map(p=>typeof p==='string'?p:p.id).filter(Boolean),canReply:!c.isReadOnly,canReact:!c.isReadOnly,canSend:!c.isReadOnly};
}
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// A new room arrives as an invitation from the bridge. Join it now and wait for
// the engine to list it, so the first message can be sent straight away.
async function openRoom(roomID,{network,title}){
 const {homeserver,accessToken}=config.matrixAccount;
 let row;
 for(let attempt=0;attempt<10&&!row;attempt++){
  if(attempt)await pause(500);
  const joined=await fetch(new URL('/_matrix/client/v3/join/'+encodeURIComponent(roomID),homeserver),{method:'POST',headers:{Authorization:'Bearer '+accessToken,'Content-Type':'application/json'},body:'{}',signal:AbortSignal.timeout(10000)}).catch(()=>null);
  if(!joined?.ok)continue;
  await matrixAction({config,dataDir},'refresh').catch(()=>{});
  const page=await matrix('/v1/chats?'+new URLSearchParams({limit:'1',onlyRoom:roomID})).catch(()=>null);
  row=page?.items?.[0];
 }
 await directory.refresh(true);
 const chat=matrixRow(row||{id:roomID,accountID:network,title});
 return directory.enrichConversation({...chat,title:!chat.title||chat.title===roomID?title:chat.title});
}
const newChat=new NewChat({config:()=>config,call:(...args)=>bridgeCall(config,...args),directory,openRoom});
async function inbox(url){
 await directory.refresh();
 const params=url.searchParams,view=params.get('view')||'all';
 const {source,workspace}=inboxSource(url),query=params.get('query')||'',cursor=params.get('cursor'),unread=params.get('unread')==='true';
 const server=params.get('server');
 if(server&&!/^(all|dm|[0-9]+)$/.test(server))throw Object.assign(new Error('Invalid Discord server'),{status:400});
 const pinSet=new Set(params.getAll('pin')),items=[],errors=[],cursors={},jobs=[];
 const marked=view==='focus'?conversationIDsWithPriority('important'):null;
 const matrixMarked=marked?.filter(id=>id.startsWith('matrix:'))??[];
 const hidden=new Set(view==='inbox'?conversationIDsWithPriority('unimportant'):[]);
 const hiddenServers=hiddenDiscordServers(url);
 if(hiddenServers.size)for(const [id,room] of directory.catalog.rooms){
  if(room.network==='discord'&&hiddenServers.has(room.serverID))hidden.add('matrix:'+id);
 }
 let continuation;
 if(cursor?.startsWith('{')){
  try{continuation=JSON.parse(cursor)}catch{throw Object.assign(new Error('Invalid inbox cursor'),{status:400})}
   if(!continuation||Array.isArray(continuation)||typeof continuation!=='object')throw Object.assign(new Error('Invalid inbox cursor'),{status:400});
 }else if(cursor)continuation={[source.startsWith('mail:')?source:'matrix']:cursor};
 const wants=key=>!continuation||(Object.hasOwn(continuation,key)&&typeof continuation[key]==='string'&&continuation[key].length>0);
 const load=(key,job)=>jobs.push(job().catch(e=>{
  errors.push({source:key,error:e?.message||String(e)});
  if(continuation?.[key])cursors[key]=continuation[key];
 }));

 const workspaceRooms=workspace?[...directory.catalog.rooms].filter(([,room])=>room.network==='slack'&&room.workspaceID===workspace).map(([roomID])=>roomID):null;
 const onlyRooms=workspaceRooms&&marked?workspaceRooms.filter(id=>marked.includes('matrix:'+id)):workspaceRooms??(marked?matrixMarked.map(id=>id.slice(7)):null);
 if((source==='all'||['slack','discord','whatsapp','matrix'].includes(source))&&wants('matrix')&&(!onlyRooms||onlyRooms.length))load('matrix',async()=>{
  const q=new URLSearchParams({limit:'200',inbox:'inbox'});
  if(source!=='all')q.append('accountIDs',source);
  if(continuation?.matrix)q.set('cursor',continuation.matrix);
  if(query)q.set('query',query);
  for(const id of onlyRooms||[])q.append('onlyRoom',id);
  for(const id of hidden)if(id.startsWith('matrix:'))q.append('excludeRoom',id.slice(7));
  if(!continuation)for(const id of pinSet)if(id.startsWith('matrix:'))q.append('includeRoom',id.slice(7));
  const d=await matrix('/v1/chats'+(query?'/search':'')+'?'+q);
  items.push(...(d.items||[]).filter(c=>!c.accountID?.includes('blueferry')).map(matrixRow));
  if(d.hasMore&&d.oldestCursor)cursors.matrix=d.oldestCursor;
 });
 if(!continuation&&(source==='all'||source==='iphone')&&(!marked||marked.some(id=>id.startsWith('blueferry:'))))load('iphone',async()=>{
  const threads=presentThreads(await blueCached('ListThreads','u',[marked?500:200]));
  items.push(...threads.filter(t=>[t.name,...(t.participant_names||[])].some(name=>conversationMatches(name,query))).map(t=>({id:'blueferry:'+t.key,remoteId:t.key,kind:'phone',source:'iphone',title:t.name,preview:t.messages?.at(-1)?.body||'',previewMessage:t.messages?.length?phoneMessage(t,t.messages.at(-1),t.messages.length-1):undefined,previewSenderName:t.is_group&&!t.messages?.at(-1)?.outgoing?t.messages?.at(-1)?.sender||'':'',...(phoneUnread(t,directory.book.preference('blueferry:'+t.key).readAt)?{unread:true,unreadCount:t.unread_count||1}:{unread:false,unreadCount:0}),timestamp:t.last_ts,activity:{lastMessageAt:Date.parse(t.last_ts)||0,lastSentAt:Date.parse(t.last_sent_ts)||0},participants:t.recipients||[],canReply:false,canReact:false,canSend:!!t.reply_ready,blue:t})));
 });
 for(const a of mailAccounts()){
  const key='mail:'+a.id;
  const markedThreads=marked?.filter(id=>id.startsWith(key+':')).map(id=>id.slice(key.length+1))??[];
  if((source==='all'||source===key)&&wants(key)&&(!marked||markedThreads.length))load(key,async()=>{
   const d=await listMail(a.id,{query:query||'in:inbox',cursor:continuation?.[key],limit:source==='all'?12:35,
    onlyThreads:marked&&!query?markedThreads:null,
    includeThreads:!continuation&&!query?[...pinSet].filter(id=>id.startsWith(key+':')).map(id=>id.slice(key.length+1)):[]});
   items.push(...d.items.map(m=>({...m,id:key+':'+m.id,remoteId:m.id,kind:'email',source:key,title:m.subject,preview:m.from+' · '+m.snippet,timestamp:m.date,canReply:true,canReact:false,canSend:true})));
   if(d.hasMore&&d.oldestCursor)cursors[key]=d.oldestCursor;
  });
 }
 await Promise.all(jobs);
 const candidates=items.filter(c=>(!workspace||directory.catalog.rooms.get(c.remoteId)?.workspaceID===workspace)&&!hidden.has(c.id)&&!c.isArchived&&!isStatusConversation(c,config.matrixAccount?.userId)).map(c=>directory.enrichConversation(c));
 let enriched=applyLocalRules(applyAttention(candidates,config.discordAttention),directory.book);
 if(unread)enriched=enriched.filter(c=>c.unread);
 if(server)enriched=enriched.filter(c=>c.source==='discord'&&(server==='all'||(server==='dm'?!c.serverID:c.serverID===server)));
 const ranked=rankInbox(enriched,directory.book,{view});
 await directory.book.save();
 return {...ranked,...inboxMetadata(),errors,cursors,hasMore:Object.keys(cursors).length>0};
}
function parseConversation(id){const thread=id.match(/^matrix-thread:([^:]+):([^:]+)$/);if(thread){const remote=decodeURIComponent(thread[1]),threadRoot=decodeURIComponent(thread[2]);if(!remote.startsWith('!')||!threadRoot.startsWith('$'))throw Object.assign(new Error('Invalid thread identity'),{status:400});return {kind:'matrix',remote,threadRoot}};if(id.startsWith('archive:'))return {kind:'archive',...archive.store.decodeToken(id)};if(id.startsWith('matrix:'))return {kind:'matrix',remote:id.slice(7)};if(id.startsWith('blueferry:'))return {kind:'blueferry',remote:id.slice(10)};const m=id.match(/^mail:(home|cmu):(.+)$/);if(m)return {kind:'mail',account:m[1],remote:m[2]};throw Object.assign(new Error('Unknown conversation ID'),{status:400})}
async function conversation(id,url){const c=parseConversation(id);
 if(c.kind==='matrix'){const q=new URLSearchParams();if(url.searchParams.get('fresh')==='true'&&!(c.threadRoot&&url.searchParams.get('contentOnly')==='true'))q.set('fresh','true');if(url.searchParams.has('cursor'))q.set('cursor',url.searchParams.get('cursor'));if(c.threadRoot)q.set('threadRoot',c.threadRoot);return matrix('/v1/chats/'+encodeURIComponent(c.remote)+'/messages?'+q)}
 if(c.kind==='mail'){const d=await readMail(c.account,c.remote);return {...d,items:d.items.map(m=>({...m,chatID:id,senderName:m.from,timestamp:m.date,linkedMessageID:null,reactions:[]}))}}
 const t=presentThreads(await blueCached('ListThreads','u',[500])).find(t=>t.key===c.remote);if(!t)throw Object.assign(new Error('Phone conversation not found'),{status:404});return {items:(t.messages||[]).map((m,i)=>phoneMessage(t,m,i)),thread:t,hasMore:false};
}
async function send(id,body,identity){const c=parseConversation(id);if(c.kind==='matrix')return matrix('/v1/chats/'+encodeURIComponent(c.remote)+'/messages','POST',{...body,...(c.threadRoot?{threadRootID:c.threadRoot}:{})},identity);if(c.kind==='mail')return sendMail(c.account,{...body,threadId:c.remote});return {transfer:await blue('SendToThreadChecked','ssbs',[c.remote,body.text,!!body.confirmGroup,body.expectedGroupToken||''])}}

const scheduleError=(message,status=400)=>Object.assign(new Error(message),{status});
const scheduleID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
function sendIdentity(c){
 if(c.kind==='matrix'){
  const {homeserver,userId}=config.matrixAccount||{};
  if(!(homeserver&&userId)&&!process.env.CHORD_TEST_TRANSPORT_URL)throw scheduleError('Connect the Matrix account before scheduling a message.',422);
  return JSON.stringify([homeserver,userId]);
 }
 if(c.kind==='mail'){
  const email=config.mailAccounts?.find(a=>a.id===c.account)?.email?.toLowerCase();
  if(!email||!mailAccounts().some(a=>a.id===c.account&&a.email.toLowerCase()===email)){
   throw scheduleError('This email account is unavailable.',422);
  }
  return email;
 }
 return 'blueferry';
}
async function refreshConfig(){
 config=await readFile(file,'utf8').then(JSON.parse);
 setMailEnabled(config.emailEnabled!==false);
}
const scheduled=new ScheduledSend(path.join(dataDir,'scheduled-send.sqlite'),async(id,identity,body,upload)=>{
 const c=parseConversation(id);
 const checkIdentity=async()=>{
  await refreshConfig();
  if(sendIdentity(c)!==identity)throw scheduleError('The account changed after this message was scheduled.',409);
 };
 await checkIdentity();
 if(upload){
  body.attachment=await matrix('/v1/assets/upload/base64','POST',upload,identity);
  await checkIdentity();
 }
 await send(id,body,identity);
 try{
  readCache.invalidate('messages:');readCache.invalidate('inbox:');readCache.invalidate('contacts:');
 }catch(e){
  console.error('Scheduled send cache refresh:',e.message);
 }
});

async function scheduleMessage(input){
 const {conversationID,title,body,sendAt,requestID}=input||{};
 if(requestID!==undefined){
  if(typeof requestID!=='string'||!scheduleID.test(requestID))throw scheduleError('Invalid schedule request ID.');
  const previous=scheduled.findRequest(requestID);
  if(previous)return previous;
 }
 if(typeof conversationID!=='string'||!conversationID||!body||typeof body!=='object'||Array.isArray(body)){
  throw scheduleError('Provide a conversation and message.');
 }
 const c=parseConversation(conversationID);
 if(c.kind==='archive'||!c.remote)throw scheduleError('Choose a writable conversation.',422);
 if(typeof body.text!=='string'||(!body.text.trim()&&!body.attachment)){
  throw scheduleError('Write a message or attach a file.');
 }
 if(c.kind==='mail')validateMailSend(body);
 let upload;
 const identity=sendIdentity(c);
 if(body.attachment){
  if(c.kind!=='matrix'||body.replyToMessageID||body.mentions||typeof body.attachment.uploadID!=='string'){
   throw scheduleError('Schedule the attachment separately from replies and mentions.',422);
  }
  upload=await matrixAction({config,dataDir},'scheduledUpload',body.attachment.uploadID,identity);
 }
 return scheduled.create({conversationID,identity,title:typeof title==='string'&&title.trim()?title:conversationID,body,upload,sendAt,requestID});
}

export const server=http.createServer(async(req,res)=>{try{
 if(!['127.0.0.1:'+port,'localhost:'+port].includes(req.headers.host))return json(res,{error:'Invalid host'},403);
 if(req.headers.origin||req.headers['sec-fetch-site']==='cross-site')return json(res,{error:'Browser cross-origin requests refused'},403);
 await refreshConfig();
 if(!equal(req.headers.authorization?.replace(/^Bearer /,''),config.apiKey))return json(res,{error:'Authentication required'},401);
 const url=new URL(req.url,'http://127.0.0.1:'+port),p=url.pathname;
 if(req.headers['x-chord-refresh']==='true')url.searchParams.set('fresh','true');
 if(p==='/api/scheduled'){
  if(req.method==='GET')return json(res,{items:scheduled.list()});
  if(req.method==='POST')return json(res,await scheduleMessage(await input(req)),201);
 }
 const scheduledID=p.startsWith('/api/scheduled/')&&p.slice('/api/scheduled/'.length);
 if(scheduledID&&scheduleID.test(scheduledID)){
  if(req.method==='PATCH')return json(res,scheduled.reschedule(scheduledID,(await input(req))?.sendAt));
  if(req.method==='DELETE')return json(res,scheduled.cancel(scheduledID));
 }
 if(req.method!=='GET'&&!p.endsWith('/attachment')&&!p.includes('/assets/'))res.once('finish',()=>{if(res.statusCode<400){readCache.invalidate('messages:');readCache.invalidate('inbox:');readCache.invalidate('contacts:')}});
 if(p==='/api/status')return json(res,{version:'0.3.0',independent:true,userID:config.matrixAccount?.userId||null,matrixConfigured:!!config.matrixAccount,homeserver:config.matrixAccount?.homeserver||null,transport:'Local Matrix bridges + direct BlueFerry + Gmail',networks:(config.bridges||[]).map(({id,name})=>({id,name})),mail:mailAccounts()});
 if(p==='/api/archive/status'&&req.method==='GET')return json(res,archive.status());
 if((p==='/api/search'||p==='/api/archive/search')&&req.method==='GET'){
  if(p==='/api/search'&&url.searchParams.get('remote')==='true'){await directory.refresh();return json(res,await searchMessages(url.searchParams.get('query')||'',{matrix,blue,mailAccounts,listMail,directory}))}
  return json(res,archive.store.search(url.searchParams.get('query')||'',{limit:url.searchParams.get('limit')||60,offset:url.searchParams.get('offset')||0}));
 }
 if(p==='/api/connections'&&req.method==='GET')return json(res,await connections(url.searchParams.get('refresh')==='true'));
 if(p==='/api/inbox'&&req.method==='GET')return json(res,await readCache.get('inbox:visibility-v4:'+createHash('sha256').update(JSON.stringify(config.discordAttention||null)).digest('hex').slice(0,12)+':'+(config.emailEnabled===false?'email-paused:':'')+(messagesPaused()?'messages-paused:':'')+queryKey(url),()=>inbox(url),{maxAge:5000,fresh:url.searchParams.get('fresh')==='true',seed:()=>seedInbox(url)}));
 if(p==='/api/discord/servers'&&req.method==='GET'){await directory.refresh();const rooms=[...directory.catalog.rooms.values()].filter(r=>r.network==='discord');return json(res,{items:directory.catalog.servers.map(g=>({...g,preferred:!config.discordAttention||(config.discordAttention.visibleServerIDs||[]).includes(g.id),channelCount:rooms.filter(r=>r.serverID===g.id).length})).sort((a,b)=>a.name.localeCompare(b.name)),directMessageCount:rooms.filter(r=>!r.serverID).length})}
 if(p==='/api/new-chat/accounts'&&req.method==='GET')return json(res,await newChat.accounts());
 if(p==='/api/new-chat/people'&&req.method==='GET')return json(res,await newChat.people(url.searchParams.get('account'),url.searchParams.get('query')||'',url.searchParams.get('remote')==='true'));
 if(p==='/api/new-chat'&&req.method==='POST')return json(res,await newChat.create(await input(req)),201);
 if(p==='/api/contacts'&&req.method==='GET'){await directory.refresh();await directory.phoneRefresh;return json(res,{items:directory.book.list(url.searchParams.get('query')||''),errors:directory.catalog.errors})}
 if(p==='/api/slack/cache-profiles'&&req.method==='POST'){const b=await input(req);return json(res,await cacheSlackProfiles(b.workspace,{dataDir,directory,cache:readCache,photos:b.photos!==false}))}
 if(p==='/api/contacts/refresh'&&req.method==='POST'){await directory.refresh(true);return json(res,{count:directory.book.list().length,errors:directory.catalog.errors})}
 if(p==='/api/contacts/merge'&&req.method==='POST'){const b=await input(req);if(b.confirm!==true)throw new Error('Review the two contacts and confirm linking');return json(res,await directory.book.merge(b.sourceID,b.targetID))}
 if(p==='/api/contacts/undo-merge'&&req.method==='POST')return json(res,await directory.book.undoMerge());
 const photo=p.match(/^\/api\/contacts\/(person_[a-f0-9]+)\/avatar$/);
 if(photo&&req.method==='GET'){await directory.refresh();const contact=directory.book.data.people[photo[1]];if(!contact||contact.redirect)return json(res,{error:'Contact not found'},404);const result=await readCache.get('media:avatar:'+photo[1],()=>avatar(contact,config.matrixAccount),{maxAge:86400000,kind:'media'});return result?json(res,result):json(res,{error:'No profile photo available'},404)}
 const person=p.match(/^\/api\/contacts\/(person_[a-f0-9]+)$/);if(person&&req.method==='GET'){await directory.refresh();const contact=directory.book.data.people[person[1]];if(!contact||contact.redirect)return json(res,{error:'Contact not found'},404);return json(res,{...directory.book.present(contact),conversations:[...directory.conversations.values()].filter(c=>c.contactIDs.includes(contact.id)).sort((a,b)=>Date.parse(b.timestamp)-Date.parse(a.timestamp))})}if(person&&req.method==='POST')return json(res,await directory.book.update(person[1],await input(req)));
 if(p==='/api/messages'&&req.method==='POST'){if(!localMacMessages)return json(res,{error:'Requires the local macOS backend'},404);const b=await input(req);if(typeof b.enabled!=='boolean')throw Object.assign(new Error('enabled must be true or false'),{status:400});const saved=await readFile(file,'utf8').then(JSON.parse);saved.messagesEnabled=b.enabled;const temporary=file+'.'+randomBytes(8).toString('hex')+'.tmp';await writeFile(temporary,JSON.stringify(saved,null,2),{mode:0o600});await rename(temporary,file);config=saved;connectionCache=null;readCache.invalidate('blue:');return json(res,{enabled:b.enabled})}
 if(p==='/api/preferences/conversation'&&req.method==='POST'){const b=await input(req);parseConversation(b.conversationID);return json(res,await directory.book.setPreference(b.conversationID,b))}

 if(p.startsWith('/api/conversations/')){
  const match=p.match(/^\/api\/conversations\/([^/]+)\/(messages|details|self-avatar|attachment|send|archive|read|unread|reaction|edit)$/);if(!match)return json(res,{error:'Unknown conversation action'},404);const id=decodeURIComponent(match[1]),action=match[2],c=parseConversation(id);
  if(c.kind==='archive'&&!['messages','details','self-avatar','attachment'].includes(action))return json(res,{error:'The local archive is read-only. Open the live conversation to make changes.'},422);
  if(c.kind==='archive'&&action==='details')return json(res,{...archive.store.getConversation(c.id),localArchive:true,readOnly:true});
  if(action==='self-avatar'&&req.method==='GET'){
   await directory.refresh();
   const identity=c.kind==='matrix'?directory.selfProfileIdentity(c.remote):null;
   if(!identity)return json(res,{error:'No profile photo for this account'},404);
   const profile={id:'self:'+identity,identities:[{key:identity}]};
   const result=await readCache.get('media:avatar:'+profile.id,()=>avatar(profile,config.matrixAccount),{maxAge:600000,kind:'media'});
   return result?json(res,result):json(res,{error:'No profile photo for this account'},404);
  }
  if(action==='details'&&req.method==='GET'){if(c.kind==='matrix'){
    const [details]=await Promise.all([matrix('/v1/chats/'+encodeURIComponent(c.remote)),directory.refresh()]);
    const room=directory.catalog.rooms.get(c.remote);
    const nicknames=room?.network==='discord'&&room.serverID
     ?await discordRoomNicknames(config,c.remote).catch(()=>({})):{};
    return json(res,directory.composerDetails(c.remote,details,nicknames));
   }if(c.kind==='blueferry')return json(res,{...(await conversation(id,url)).thread,status:await blue('GetStatus')});return json(res,{account:mailAccounts().find(a=>a.id===c.account),threadID:c.remote})}
  if(action==='messages'&&req.method==='GET'){
   const page=await cachedMessages(id,url);
   if(c.threadRoot&&url.searchParams.get('contentOnly')==='true')return json(res,page);
   return json(res,await addDiscordReactionCounts(id,page,url.searchParams.get('fresh')==='true'));
  }
  const b=await input(req);if(action==='send'&&req.method==='POST')return json(res,await send(id,b));
  if(action==='attachment'&&req.method==='POST'){
   if(c.kind==='archive'){const result=archive.store.attachment(c.id,b.messageID,b.index??0,b.attachmentID);return result?json(res,result):json(res,{error:'This attachment has not been downloaded locally.'},404)}
   if(c.kind==='blueferry')throw new Error('Bluetooth attachments are unavailable');
   if(typeof b.messageID!=='string'||!b.messageID)throw Object.assign(new Error('messageID is required'),{status:400});
   if(c.kind==='mail')return json(res,await readCache.get('media:mail:'+id+':'+b.messageID+':'+b.attachmentID,()=>mailAttachment(c.account,b.messageID,b.attachmentID),{maxAge:30*86400000,kind:'media',context:{conversationID:id,messageID:b.messageID,attachmentID:b.attachmentID,index:b.index??0}}));
   const index=b.index??0;if(!Number.isSafeInteger(index)||index<0)throw Object.assign(new Error('Attachment index must be a nonnegative integer'),{status:400});
   const mediaKey=b.attachmentID?'media:attachment-id:'+id+':'+b.messageID+':'+encodeURIComponent(b.attachmentID):'media:attachment:'+id+':'+b.messageID+':'+index;
   return json(res,await readCache.get(mediaKey,()=>matrixAction({config,dataDir},'attachment',c.remote,b.messageID,index,b.attachmentID),{maxAge:30*86400000,kind:'media',context:{conversationID:c.threadRoot?'matrix:'+c.remote:id,messageID:b.messageID,attachmentID:b.attachmentID,index}}));
  }
  if(['archive','read','unread'].includes(action)&&req.method==='POST'){
   if(c.kind==='mail')return json(res,await modifyMail(c.account,c.remote,action==='archive'?{archived:b.archived??true}:{read:action==='read'}));
   if(c.kind==='blueferry'){if(action!=='read')throw new Error('This phone action is unsupported');await directory.book.markRead(id);return json(res,{updated:await blue('MarkThreadRead','s',[c.remote]),readAt:directory.book.preference(id).readAt})}
   return json(res,await matrix('/v1/chats/'+encodeURIComponent(c.remote)+'/'+action,'POST',b));
  }
  if(c.kind!=='matrix')throw Object.assign(new Error('Native message replies and reactions are unavailable for this connection'),{status:422});
  if(action==='reaction')return json(res,await matrix('/v1/chats/'+encodeURIComponent(c.remote)+'/messages/'+encodeURIComponent(b.messageID)+'/reactions'+(b.remove?'/'+encodeURIComponent(b.reactionKey):''),b.remove?'DELETE':'POST',b.remove?undefined:{reactionKey:b.reactionKey}));
  if(action==='edit')return json(res,await matrix('/v1/chats/'+encodeURIComponent(c.remote)+'/messages/'+encodeURIComponent(b.messageID),'PUT',{text:b.text,...(b.mentions?{html:b.html,mentions:b.mentions}:{})}));
 }
 if(p.startsWith('/api/v1/'))return json(res,await matrix(p.slice(4)+url.search,req.method,req.method==='GET'?undefined:await input(req)));
 if(p==='/api/blueferry/status')return json(res,await blue('GetStatus'));
 if(p==='/api/blueferry/threads')return json(res,presentThreads(await blueCached('ListThreads','u',[200])));
 if(p==='/api/blueferry/participants'&&req.method==='POST'){const b=await input(req);if(!Array.isArray(b.recipients)||b.recipients.length<2||b.recipients.length>20)throw new Error('Provide the complete verified roster of 2 to 20 recipients');return json(res,await blue('SetGroupParticipants','sas',[b.threadKey,b.recipients.length,...b.recipients]))}
 if(p==='/api/mail/accounts')return json(res,{items:mailAccounts()});
 const mail=p.match(/^\/api\/mail\/(home|cmu)\/(threads|thread|attachment|send)(?:\/([^/]+))?$/);if(mail){
  const [,a,action,id]=mail;
  if(action==='threads')return json(res,await readCache.get('mail-search:'+a+':'+queryKey(url),()=>listMail(a,{query:url.searchParams.get('query')||undefined,cursor:url.searchParams.get('cursor')}),{maxAge:15000,fresh:url.searchParams.get('fresh')==='true'}));
  if(action==='thread')return json(res,await cachedMessages('mail:'+a+':'+decodeURIComponent(id),url));
  if(action==='attachment'){
   const messageID=url.searchParams.get('messageID'),attachmentID=url.searchParams.get('attachmentID');
   const c=archive.store.db.prepare('SELECT conversation_id FROM current_messages WHERE namespace=? AND message_id=? AND conversation_id LIKE ? LIMIT 1').get(namespace,messageID,'mail:'+a+':%');
   const key=c?'media:mail:'+c.conversation_id+':'+messageID+':'+attachmentID:'media:mail-message:'+a+':'+messageID+':'+attachmentID;
   return json(res,await readCache.get(key,()=>mailAttachment(a,messageID,attachmentID),{maxAge:30*86400000,kind:'media',context:{conversationID:c?.conversation_id,messageID}}));
  }
  if(action==='send'&&req.method==='POST')return json(res,await sendMail(a,await input(req)));
 }
 if(p==='/api/bridges')return json(res,{items:await Promise.all((config.bridges||[]).map(async b=>{try{return {id:b.id,name:b.name,available:true,info:await bridgeInfo(config,b.id)}}catch(e){return {id:b.id,name:b.name,available:false,error:e?.message||String(e)}}}))});
 const bridge=p.match(/^\/api\/bridges\/(whatsapp|slack|discord)\/(start|state|submit|guilds|guild)$/);if(bridge){const [,id,action]=bridge;if(action==='state')return json(res,loginState(id));if(action==='guilds')return json(res,await guilds(config));const b=await input(req);if(action==='start')return json(res,await startBridgeLogin(config,id,b.flow));if(action==='submit')return json(res,await submitBridgeLogin(config,id,b));if(action==='guild')return json(res,await enableGuild(config,b.guildID))}
 if(p==='/api/matrix/crypto')return json(res,await matrixAction({config,dataDir},'crypto'));
 if(p==='/api/matrix/diagnostics'){const roomId=url.searchParams.get('roomID');if(!roomId)throw new Error('A roomID is required');return json(res,await matrixAction({config,dataDir},'diagnostics',roomId))}
 if(p==='/api/matrix/refresh'&&req.method==='POST')return json(res,await matrixAction({config,dataDir},'refresh'));
 if(p==='/api/matrix/emoji'&&req.method==='GET'){const mxc=url.searchParams.get('mxc')||'';return json(res,await readCache.get('media:emoji:'+mxc,()=>downloadEmoji(config.matrixAccount,mxc),{maxAge:30*86400000,kind:'media'}))}
 if(p==='/api/discord/room-emoji'&&req.method==='GET'){
  const roomID=url.searchParams.get('roomID'),emojiID=url.searchParams.get('emojiID');
  if(emojiID||!roomID?.startsWith('!'))return json(res,await discordRoomEmoji(config,roomID,emojiID));
  await directory.refresh();
  const page=await discordEmojiCatalog(roomID,directory.catalog.rooms.get(roomID)?.serverID);
  setImmediate(()=>warmDiscordEmojiCatalogs().catch(()=>{}));
  return json(res,page);
 }
 if(p==='/api/slack/emoji-image'&&req.method==='GET'){
  await directory.refresh();
  const room=directory.catalog.rooms.get(url.searchParams.get('roomID')),name=url.searchParams.get('name');
  const item=room?.network==='slack'?directory.catalog.slackEmojiCatalog.get(room.workspaceID)?.get(name):null;
  if(!item?.url)return json(res,{error:'Slack emoji image unavailable'},404);
  return json(res,await readCache.get('media:slack-emoji:'+room.workspaceID+':'+name,()=>downloadSlackEmoji(item.url),{maxAge:30*86400000,kind:'media'}));
 }
 if(p==='/api/discord/emoji-image'&&req.method==='GET'){
  const id=url.searchParams.get('id')||'';
  return json(res,await readCache.get('media:discord-emoji:'+id,()=>downloadDiscordEmoji(id),{maxAge:30*86400000,kind:'media'}));
 }
 if(p==='/api/openapi.json')return json(res,JSON.parse(await readFile(path.join(root,'openapi.json'),'utf8')));
 if(p==='/api/audit')return json(res,JSON.parse(await readFile(path.join(dataDir,'audit.json'),'utf8')));
 return json(res,{error:'Not found'},404);
}catch(e){json(res,{error:e?.message||String(e)},e.status||500)}});
server.on('listening',()=>scheduled.start());
server.on('close',()=>void scheduled.stop());
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))server.listen(port,'127.0.0.1',()=>console.log('Chord API on http://127.0.0.1:'+port));
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))for(const signal of ['SIGINT','SIGTERM'])process.once(signal,async()=>{setTimeout(()=>process.exit(0),3000).unref();try{await scheduled.stop();await closeMatrixWorker();await archive.close();await readCache.idle();readCache.close()}finally{server.close(()=>process.exit(0))}});
