import {conversationMatches} from './search.mjs';
import {mkdir} from 'node:fs/promises';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {randomBytes} from 'node:crypto';
import {openMatrixStore} from './matrix-store.mjs';
import {ArchiveStore,accountNamespace,digest,DAY,RETENTION_DAYS} from './archive-store.mjs';
import {readHistory,writeHistory} from './history-file.mjs';

const enc=encodeURIComponent;
// Room state (names, bridge info, membership) re-sent by a bridge is not conversation activity.
const ACTIVITY_VERSION=4;
const SNAPSHOT_INTERVAL_MS=15000;
const MESSAGE_TYPES=['m.room.message','m.room.encrypted','m.sticker'];
const isMessageEvent=e=>!!e&&e.state_key===undefined&&(!e.type||MESSAGE_TYPES.includes(e.type));
const networkFor=id=>/discord/i.test(id)?'Discord':/slack/i.test(id)?'Slack':/whatsapp/i.test(id)?'WhatsApp':/blueferry/i.test(id)?'Messages':'Matrix';
const page=(items,limit=200,offset=0)=>({items:items.slice(offset,offset+limit),hasMore:items.length>offset+limit,oldestCursor:String(offset+limit),newestCursor:null});
const threadEvent=event=>event?.content?.['m.relates_to']?.rel_type==='m.thread';
const isChannelEvent=e=>isMessageEvent(e)&&!threadEvent(e)&&e.content?.['m.relates_to']?.rel_type!=='m.replace';
const threadMessage=message=>!!(message?.threadRootID&&message.threadRootID!==message.id);
export function reactionRecord(source){
 const content=source?.content||source?.raw?.content||{};
 const relates=content['m.relates_to']||{};
 const key=source?.reactionKey||source?.key||relates.key;
 if(!key)return null;
 const custom=content['fi.mau.discord.reaction']||content['fi.mau.slack.reaction']||null;
 const image=String(key).startsWith('mxc://')?key:(typeof custom?.mxc==='string'&&custom.mxc.startsWith('mxc://')?custom.mxc:undefined);
 let shortcode=typeof content['com.beeper.reaction.shortcode']==='string'?content['com.beeper.reaction.shortcode']:undefined;
 if(!shortcode&&custom?.name)shortcode=':'+String(custom.name).replace(/^:|:$/g,'')+':';
 if(typeof shortcode==='string')shortcode=shortcode.trim();
 const participantID=source.participantID||source.sender?.userId||(typeof source.sender==='string'?source.sender:undefined);
 const record={id:source.id||source.eventId||source.event_id,reactionKey:key,participantID};
 if(image)record.image=image;
 if(shortcode)record.shortcode=shortcode;
 return record;
}
// Sidebar preview and sort follow the main timeline. A reply inside a thread
// must not replace the channel preview or pull the row upward.
function roomListing(c,timeline){
 const messages=timeline||[];
 const own=new Set(messages.filter(m=>m.isSender).map(m=>m.id));
 const channel=[...messages].reverse().find(m=>!threadMessage(m));
 const newestThread=[...messages].reverse().find(threadMessage);
 const storedTime=Date.parse(c.lastActivity)||0;
 const channelTime=Date.parse(channel?.timestamp)||0;
 const previewFromThread=!!(newestThread?.text&&c.preview?.text===newestThread.text);
 const activity=previewFromThread?(channelTime||storedTime):Math.max(storedTime,channelTime);
 const recent=m=>!threadMessage(m)&&!m.isSender&&Date.parse(m.timestamp)>Date.now()-30*86400000;
 const preview=channel?.text&&(previewFromThread||!c.preview?.text||channelTime>=storedTime)?channel:(previewFromThread?{text:''}:c.preview);
 return {...c,lastActivity:activity?new Date(activity).toISOString():c.lastActivity,direct:c.type==='single',signals:{mention:!!c.highlightCount||messages.some(m=>recent(m)&&m.isMention),replyToYou:messages.some(m=>recent(m)&&own.has(m.linkedMessageID))},preview};
}

export class MatrixProvider{
 constructor(client,account,{dataDir,save=true,archive}={}){this.client=client;this.account=account;this.dataDir=dataDir;this.persist=save;this.archive=archive;this.chats=new Map();this.timelines=new Map();this.reactions=new Map();this.uploads=new Map();this.mediaFiles=new Map();this.error=null;this.started=false;this.flushTimer=null;this.relationCache=new Map();this.messageFetches=new Map();this.relationRefresh=new Map();this.relationVersions=new Map();}
 async raw(method,p,body,query){
  // Metadata does not need the crypto worker. Use a bounded HTTP request so a
  // homeserver reconnect cannot leave room discovery waiting on its sync loop.
  if(this.account.homeserver){
   const url=new URL(p,this.account.homeserver);for(const [k,v] of Object.entries(query||{}))url.searchParams.set(k,v);
   const r=await fetch(url,{method,headers:{Authorization:'Bearer '+this.account.accessToken,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
   const value=await r.json();if(!r.ok)throw Object.assign(new Error(value.error||`Matrix returned ${r.status}`),{status:r.status});return value;
  }
  const r=await this.client.raw.request({method,path:p,body,query});if(r.status<200||r.status>=300)throw Object.assign(new Error(r.body?.error||`Matrix returned ${r.status}`),{status:r.status});return r.body
 }
 async start(){
  if(this.started)return;await this.client.boot();
  if(this.persist){const saved=await readHistory(this.dataDir).catch(e=>{if(e.code!=='ENOENT')throw e;return null});if(saved){this.chats=new Map(saved.chats||[]);this.timelines=new Map(saved.timelines||[]);this.reactions=new Map(saved.reactions||[]);this.mediaFiles=new Map(saved.mediaFiles||[]);if(saved.syncToken)this.syncToken=saved.syncToken}}
  await this.refreshRooms();this.subscription=await this.client.subscribe(undefined,e=>this.onEvent(e));this.subscription.done.catch(e=>{this.error=e.message});this.started=true;this.scheduleActivityRepair();
 }
 // Repair existing summaries without delaying the first inbox response.
 scheduleActivityRepair(){
  if(!this.persist||this.closing||this.activityRepair||Date.now()<(this.nextActivityRepair||0))return;
  this.nextActivityRepair=Date.now()+60000;
  this.activityRepair=this.repairActivity().catch(e=>{this.error=e.message}).finally(()=>{this.activityRepair=null});
 }
 async repairActivity(){
  const pending=[...this.chats.keys()].filter(id=>this.chats.get(id).activityVersion!==ACTIVITY_VERSION);
  for(let i=0;i<pending.length&&!this.closing;i+=4){
   await Promise.all(pending.slice(i,i+4).map(async id=>{
    const room=this.chats.get(id),previous=room.lastActivity;
    const timeline=Date.parse(this.timelines.get(id)?.findLast(m=>!threadMessage(m))?.timestamp)||0;
    let latest=Math.max(timeline,this.observedActivity?.get(id)||0,this.archive?.latestMessageAt?.('matrix:'+id)||0);
    let cursor;
    if(!latest){
     try{({latest,cursor}=await this.latestMessageOnServer(id,room.activityRepairCursor))}
     catch(e){
      if(room.activityRepairCursor&&e.status===400&&this.chats.get(id)?.activityRepairCursor===room.activityRepairCursor){
       delete this.chats.get(id).activityRepairCursor;this.scheduleSave();
      }
      return;
     }
    }
    const current=this.chats.get(id);
    if(this.closing||!current||current.lastActivity!==previous)return;
    if(cursor){current.activityRepairCursor=cursor;this.scheduleSave();return}
    delete current.activityRepairCursor;
    this.chats.set(id,{...current,activityVersion:ACTIVITY_VERSION,...(latest?{lastActivity:new Date(latest).toISOString()}:{})});
    this.observedActivity?.delete(id);
    this.scheduleSave();
   }));
  }
 }
 async latestMessageOnServer(roomId,from){
  for(let i=0;i<3;i++){
   const page=await this.raw('GET',`/_matrix/client/v3/rooms/${enc(roomId)}/messages`,undefined,{dir:'b',limit:'20',filter:JSON.stringify({types:MESSAGE_TYPES}),...(from?{from}:{})});
   const latest=page.chunk?.find(isChannelEvent)?.origin_server_ts;
   if(latest)return {latest};
   if(!page.end||page.end===from)return {latest:0};
   from=page.end;
  }
  return {latest:0,cursor:from};
 }
 async refreshRooms(){
  if(this.roomRefresh)return this.roomRefresh;
  this.roomRefresh=this.refreshRoomsNow().then(()=>this.scheduleActivityRepair()).finally(()=>{this.roomRefresh=null});
  return this.roomRefresh;
 }
 async refreshRoomsNow(){
  // Ask Synapse to keep thread replies out of the room totals. With this flag,
  // notification_count and highlight_count are the main timeline only.
  // Reuse next_batch so a warm inbox is an incremental sync. The first sync
  // after a worker start is still a full snapshot; a rejected token falls back.
  const filter=JSON.stringify({presence:{types:[]},room:{timeline:{limit:1,unread_thread_notifications:true},state:{lazy_load_members:true},ephemeral:{types:[]}}});
  let full=!this.syncToken;
  const sync=query=>this.raw('GET','/_matrix/client/v3/sync',undefined,query);
  let snapshot;
  try{snapshot=await sync({timeout:'0',filter,...(this.syncToken?{since:this.syncToken}:{})})}
  catch(e){
   if(full||(e.status!==400&&e.status!==403))throw e;
   this.syncToken=undefined;full=true;snapshot=await sync({timeout:'0',filter});
  }
  const invites=Object.entries(snapshot.rooms?.invite||{}).filter(([,room])=>room.invite_state?.events?.some(e=>e.type==='m.room.member'&&e.state_key===this.account.userId&&e.content?.membership==='invite'&&/^@(slack|discord|whatsapp)(bot|_).*:chord\.local$/.test(e.sender||'')));
  // Join in the background. An initial import may contain hundreds of rooms;
  // waiting for all of them would hide the inbox until the import completed.
  if(invites.length&&!this.inviteWork){
   this.inviteWork=(async()=>{for(let i=0;i<invites.length;i+=3)await Promise.all(invites.slice(i,i+3).map(async([roomId])=>{try{await this.raw('POST',`/_matrix/client/v3/join/${enc(roomId)}`,{})}catch(e){this.error=e.message}}))})().finally(()=>{this.inviteWork=null;this.lastRoomRefresh=0});
  }
  const directEvent=snapshot.account_data?.events?.find(e=>e.type==='m.direct');
  if(directEvent||full)this.directRooms=new Set(Object.values(directEvent?.content||{}).flat());
  const dm=this.directRooms||new Set();
  for(const [roomId,room] of Object.entries(snapshot.rooms?.join||{})){
   const state=[...(room.state?.events||[]),...(room.timeline?.events||[]).filter(e=>e.state_key!==undefined)];const find=t=>state.find(e=>e.type===t)?.content;
   if(find('m.room.create')?.type==='m.space')continue;
   const bridge=find('m.bridge')||find('uk.half-shot.bridge');const old=this.chats.get(roomId)||{};const freshRoom=full||!old.id;
   let accountID=old.accountID,network=old.network;
   if(bridge||freshRoom){accountID=bridge?.protocol?.id||'matrix';accountID=/slack/i.test(accountID)?'slack':/discord/i.test(accountID)?'discord':/whatsapp/i.test(accountID)?'whatsapp':accountID;network=bridge?.protocol?.displayname||networkFor(accountID)}
   const people=state.filter(e=>e.type==='m.room.member'&&e.content?.membership==='join').map(e=>({id:e.state_key,fullName:e.content.displayname||e.state_key,isSelf:e.state_key===this.account.userId}));
   const prefs=room.account_data?.events?.find(e=>e.type==='org.chord.chat')?.content||{};const marked=room.account_data?.events?.find(e=>e.type==='m.marked_unread')?.content?.unread;
   const events=room.timeline?.events||[],channelEvent=events.findLast(isChannelEvent);const summaryCount=room.summary?.['m.joined_member_count'];
   let title,description,type,participants;
   if(freshRoom){
    title=find('m.room.name')?.name||bridge?.channel?.displayname||people.filter(p=>!p.isSelf).map(p=>p.fullName).slice(0,3).join(', ')||roomId;
    description=find('m.room.topic')?.topic;type=dm.has(roomId)||summaryCount===2?'single':'group';
    participants={items:people.length?people:old.participants?.items||[],total:summaryCount||people.length,hasMore:(summaryCount||people.length)>people.length};
   }else{
    const name=state.find(e=>e.type==='m.room.name')?.content?.name,topic=state.find(e=>e.type==='m.room.topic');
    title=name||bridge?.channel?.displayname||old.title||roomId;description=topic?topic.content?.topic:old.description;
    type=(directEvent||summaryCount!==undefined)?(dm.has(roomId)||summaryCount===2?'single':'group'):(old.type||'group');
    const merged=new Map((old.participants?.items||[]).map(p=>[p.id,p]));
    for(const e of state)if(e.type==='m.room.member'){if(e.content?.membership==='join')merged.set(e.state_key,{id:e.state_key,fullName:e.content.displayname||e.state_key,isSelf:e.state_key===this.account.userId});else if(e.content?.membership==='leave'||e.content?.membership==='ban')merged.delete(e.state_key)}
    const items=[...merged.values()],total=summaryCount!==undefined?summaryCount:(old.participants?.total||items.length);
    participants={items,total,hasMore:total>items.length};
   }
   const threadOnly=events.some(threadEvent)&&!channelEvent;
   if(old.activityVersion!==ACTIVITY_VERSION&&channelEvent?.origin_server_ts){
    const observed=this.observedActivity??=new Map();
    observed.set(roomId,Math.max(observed.get(roomId)||0,channelEvent.origin_server_ts));
   }
   const notes=room.unread_notifications;
   let rawHighlights=(notes||freshRoom)?(notes?.highlight_count||0):(old.rawHighlightCount||0),notificationCount=(notes||freshRoom)?(notes?.notification_count||0):(old.unreadCount||0);
   // A sync batch that is only thread replies must not raise the badge, even
   // when the homeserver still folds those replies into its notification totals.
   if(threadOnly){if(notificationCount>(old.unreadCount||0))notificationCount=old.unreadCount||0;if(rawHighlights>(old.rawHighlightCount||0))rawHighlights=old.rawHighlightCount||0}
   const readBasis=Math.max(channelEvent?.origin_server_ts||0,Date.parse(old.lastActivity)||0);
   const locallyRead=old.localReadAt&&readBasis<=old.localReadAt;
   const readHighlightBaseline=old.localReadAt?Math.min(old.readHighlightBaseline??rawHighlights,rawHighlights):0;
   const lastActivity=channelEvent?.origin_server_ts?new Date(Math.max(channelEvent.origin_server_ts,Date.parse(old.lastActivity)||0)).toISOString():(old.lastActivity||new Date(0).toISOString());
   const preview=channelEvent?.content?.body?{id:channelEvent.event_id,timestamp:channelEvent.origin_server_ts?new Date(channelEvent.origin_server_ts).toISOString():undefined,text:channelEvent.content.body,senderName:participants?.items?.find(p=>p.id===channelEvent.sender)?.fullName||channelEvent.sender,senderID:channelEvent.sender,isSender:channelEvent.sender===this.account.userId}:old.preview;
   this.chats.set(roomId,{...old,id:roomId,accountID,network:network||networkFor(accountID||'matrix'),title,description,type,participants,lastActivity,rawHighlightCount:rawHighlights,readHighlightBaseline,highlightCount:locallyRead?0:Math.max(0,rawHighlights-readHighlightBaseline),unreadCount:locallyRead?0:notificationCount,isMarkedUnread:old.localMarkedUnread?true:locallyRead?false:marked??old.isMarkedUnread??false,isArchived:prefs.archived??old.isArchived??false,isMuted:old.isMuted||false,isReadOnly:false,capabilities:{reply:2,reaction:2,edit:2,archive:true,markAsUnread:true},preview});
  }
  if(snapshot.next_batch)this.syncToken=snapshot.next_batch;
  if(full||directEvent||Object.keys(snapshot.rooms?.join||{}).length) this.scheduleSave();
  this.lastRoomRefresh=Date.now();
 }
 scheduleSave(){
  if(!this.persist||this.flushTimer)return;
  // Batch recovery snapshots. Live messages are retained separately as they arrive.
  this.flushTimer=setTimeout(()=>{
   this.flushTimer=null;
   this.save().catch(e=>this.error=e.message);
  },SNAPSHOT_INTERVAL_MS);
  this.flushTimer.unref();
 }
 async save(){
  if(!this.persist)return;
  this.coldSaved??=new Map();
  const cutoff=Date.now()-RETENTION_DAYS*DAY,timelines=[],hotIDs=new Set();
  for(const [id,messages] of this.timelines){
   const hot=[],pending=[];
   for(const m of messages){
    if(!this.archive||Date.parse(m.timestamp)>=cutoff||!Number.isFinite(Date.parse(m.timestamp))){hot.push(m);hotIDs.add(id+'|'+m.id);continue}
    const saved={...m,reactions:this.reactions.get(id+'|'+m.id)||m.reactions||[]},hash=digest(JSON.stringify(saved)),key=id+'|'+m.id;
    // Confirm the full old version is durably captured before omitting its body
    // from the small startup snapshot. A failed capture leaves the old file intact.
    if(this.coldSaved.get(key)!==hash)pending.push({saved,key,hash});
   }
   for(let i=0;i<pending.length;i+=100){const batch=pending.slice(i,i+100);this.retain(id,batch.map(x=>x.saved),{historical:true});for(const x of batch)this.coldSaved.set(x.key,x.hash)}
   timelines.push([id,hot]);
  }
  const snapshot={chats:[...this.chats],timelines,reactions:[...this.reactions].filter(([key])=>hotIDs.has(key)),mediaFiles:[...this.mediaFiles],...(this.syncToken?{syncToken:this.syncToken}:{})};
  // Snapshot eagerly so queued writes cannot observe a subsequently mutated message.
  const stable=JSON.parse(JSON.stringify(snapshot));
  this.saveWork=(this.saveWork||Promise.resolve()).catch(()=>{}).then(()=>writeHistory(this.dataDir,stable));
  return this.saveWork;
 }

 onEvent(event){
  if(event.kind==='invite'&&event.roomId&&/^@(slack|discord|whatsapp)(bot|_).*:chord\.local$/.test(event.inviter||'')){this.client.rooms.join({roomIdOrAlias:event.roomId}).then(()=>this.refreshRooms()).catch(e=>this.error=e.message);return}
  if(event.kind==='error'||event.kind==='decryptionError'){this.error=event.error;return}
  const room=this.chats.get(event.roomId);
  if(event.kind==='message'){
   const message=this.normalizeMessage(event);const timeline=this.timelines.get(event.roomId)||[];const index=timeline.findIndex(m=>m.id===message.id);if(index>=0)timeline[index]=message;else timeline.push(message);timeline.sort((a,b)=>new Date(a.timestamp)-new Date(b.timestamp));this.timelines.set(event.roomId,timeline);
   if(room&&!threadMessage(message)&&Date.parse(message.timestamp)>=(Date.parse(room.lastActivity)||0)){room.preview={id:message.id,timestamp:message.timestamp,text:message.text,senderName:message.senderName,senderID:message.senderID,isSender:message.isSender};room.lastActivity=message.timestamp;}
  }else if(event.kind==='reaction'){
   const key=event.roomId+'|'+event.relatesTo;this.relationVersions.set(key,(this.relationVersions.get(key)||0)+1);const current=this.reactions.get(key)||this.archive?.message('matrix:'+event.roomId,event.relatesTo)?.reactions||[];const filtered=current.filter(r=>r.id!==event.eventId);if(event.added){const record=reactionRecord(event);if(record)filtered.push(record)}this.reactions.set(key,filtered);
  }else if(event.kind==='event'&&event.type==='m.room.redaction'){
   const redacts=event.raw?.redacts||event.content?.redacts;for(const [key,items] of this.reactions)this.reactions.set(key,items.filter(r=>r.id!==redacts));const m=this.timelines.get(event.roomId)?.find(m=>m.id===redacts)||this.archive?.message('matrix:'+event.roomId,redacts);if(m){m.isDeleted=true;m.text='[Message deleted]';m.attachments=[];m.reactions=[];this.retain(event.roomId,[m])}
  }else if(event.class==='state'&&room&&event.type==='m.room.name'){
   if(!event.content?.name||room.title===event.content.name)return;
   room.title=event.content.name;
  }else if(event.class==='state'&&room&&event.type==='m.room.topic'){
   if(room.description===event.content?.topic)return;
   room.description=event.content?.topic;
  }else return;
  if(event.kind==='message')this.retain(event.roomId,[this.timelines.get(event.roomId).find(m=>m.id===event.eventId)]);
  else if(event.kind==='reaction'){const m=this.timelines.get(event.roomId)?.find(m=>m.id===event.relatesTo)||this.archive?.message('matrix:'+event.roomId,event.relatesTo);if(m)this.retain(event.roomId,[m])}
  this.scheduleSave();
 }
 retain(roomId,messages,options){const c=this.chats.get(roomId)||{};this.archive?.recordMessages('matrix:'+roomId,messages.filter(Boolean).map(m=>({...m,reactions:this.reactions.get(roomId+'|'+m.id)||m.reactions||[]})),{title:c.title||roomId,source:c.accountID||'matrix',kind:'chat',timestamp:c.lastActivity},options)}
 normalizeMessage(m){
  const room=this.chats.get(m.roomId),userId=m.sender?.userId||m.raw?.sender;const person=room?.participants?.items.find(p=>p.id===userId);const attachments=(m.attachments||[]).map(a=>{
   const id=a.contentUri||a.encryptedFile?.url;if(id&&a.encryptedFile)this.mediaFiles.set(id,a.encryptedFile);
   return {id,type:a.kind==='image'?'img':a.kind,fileName:a.filename,mimeType:a.contentType,fileSize:a.size,...(a.width?{size:{width:a.width,height:a.height}}:{})};
  });
  return {id:m.eventId,chatID:m.roomId,accountID:room?.accountID||'matrix',senderID:userId,senderName:person?.fullName||userId,timestamp:new Date(m.timestamp||m.raw?.origin_server_ts||0).toISOString(),sortKey:String(m.timestamp||0),text:m.text||'',isMention:!!m.mentions?.userIds?.includes(this.account.userId),isSender:m.sender?.isMe??userId===this.account.userId,linkedMessageID:m.replyTo||m.threadRoot,threadRootID:m.threadRoot||null,replyCount:Number(m.raw?.unsigned?.['m.relations']?.['m.thread']?.count)||0,attachments,isDeleted:false,...(m.edited?{editedTimestamp:new Date(m.timestamp||0).toISOString()}:{}),reactions:this.reactions.get(m.roomId+'|'+m.eventId)||[]};
 }
 async getChat(roomId){
  let room=this.chats.get(roomId);if(!room){await this.refreshRooms();room=this.chats.get(roomId)}if(!room){const info=await this.client.rooms.get({roomId});room={id:roomId,accountID:'matrix',network:'Matrix',title:info.name||roomId,description:info.topic,type:info.isDM?'single':'group',participants:{items:[],total:info.memberCount||0,hasMore:false},lastActivity:new Date().toISOString(),unreadCount:0,isReadOnly:false,capabilities:{reply:2,reaction:2,edit:2,archive:true,markAsUnread:true}};this.chats.set(roomId,room);}
  const {members}=await this.client.rooms.listMembers({roomId,membership:'join'});room.participants={items:members.map(m=>({id:m.userId,fullName:m.displayName||m.userId,isSelf:m.userId===this.account.userId})),total:members.length,hasMore:false};return room;
 }
 async refreshReactions(roomId,items,fresh=false){
  const due=items.filter(m=>fresh||Date.now()-(this.relationCache.get(roomId+'|'+m.id)||0)>300000);
  const changed=[];
  for(let offset=0;offset<due.length;offset+=6)await Promise.all(due.slice(offset,offset+6).map(async m=>{
   const key=roomId+'|'+m.id;
   if(this.relationRefresh.has(key))return this.relationRefresh.get(key);
   const version=this.relationVersions.get(key)||0;
   const work=(async()=>{
    try{
     const records=new Map(),tokens=new Set();
     let from;
     do{
      const data=await this.raw('GET',`/_matrix/client/v1/rooms/${enc(roomId)}/relations/${enc(m.id)}/m.annotation/m.reaction`,undefined,{limit:'100',...(from?{from}:{})});
      for(const event of data.chunk||[]){
       const record=reactionRecord({id:event.event_id,sender:event.sender,content:event.content});
       if(record)records.set(record.id,record);
      }
      from=data.next_batch;
      if(from&&tokens.has(from))return;
      if(from)tokens.add(from);
     }while(from);
     if(version!==(this.relationVersions.get(key)||0))return;
     const next=[...records.values()];
     if(!isDeepStrictEqual(this.reactions.get(key)||[],next))changed.push(m);
     if(next.length||this.reactions.has(key)||m.reactions?.length)this.reactions.set(key,next);
     this.relationCache.set(key,Date.now());
    }catch{}
   })().finally(()=>this.relationRefresh.delete(key));
   this.relationRefresh.set(key,work);return work;
  }));
  if(changed.length){this.retain(roomId,changed);this.scheduleSave()}
 }
 async listMessages(roomId,cursor,direction,threadRoot,fresh=false){
  const key=JSON.stringify([roomId,cursor||'',direction||'',threadRoot||'',fresh]);
  if(this.messageFetches.has(key))return this.messageFetches.get(key);
  const work=this.fetchMessages(roomId,cursor,direction,threadRoot,fresh).finally(()=>{this.messageFetches.delete(key)});
  this.messageFetches.set(key,work);return work;
 }
 async fetchMessages(roomId,cursor,direction,threadRoot,fresh){
  if(!this.chats.has(roomId))await this.getChat(roomId);
  const result=await this.client.messages.list({roomId,limit:50,...(threadRoot?{threadRoot}:{}),...(cursor?{cursor}:{}),direction:direction==='after'?'forward':'backward'});
  const items=result.messages.map(m=>this.normalizeMessage(m));
  const roots=threadRoot?[threadRoot]:[...new Set(items.map(m=>m.threadRootID).filter(Boolean))];
  for(const root of roots){
   if(items.some(m=>m.id===root))continue;
   let parent=this.timelines.get(roomId)?.find(m=>m.id===root)||this.archive?.message('matrix:'+roomId,root);
   if(!parent){try{const fetched=await this.client.messages.get({roomId,eventId:root});if(fetched.message)parent=this.normalizeMessage(fetched.message)}catch{}}
   if(parent)items.push({...parent,threadRootID:null});
  }
  for(const m of items)if(!m.threadRootID)m.replyCount=Math.max(m.replyCount||0,items.filter(reply=>reply.threadRootID===m.id).length);
  items.sort((a,b)=>Date.parse(a.timestamp)-Date.parse(b.timestamp));
  if(fresh){
   await this.refreshReactions(roomId,items,true);
   for(const item of items)item.reactions=this.reactions.get(roomId+'|'+item.id)||item.reactions;
  }else this.refreshReactions(roomId,items).catch(e=>{this.error=e.message});
  const prior=new Map((this.timelines.get(roomId)||[]).map(m=>[m.id,m]));
  const changed=items.filter(m=>!isDeepStrictEqual(m,prior.get(m.id)));
  if(changed.length){
   for(const message of changed)prior.set(message.id,message);
   this.timelines.set(roomId,[...prior.values()].sort((a,b)=>Date.parse(a.timestamp)-Date.parse(b.timestamp)));
   this.scheduleSave();
  }
  this.retain(roomId,items);
  return {items,hasMore:!!result.nextCursor,oldestCursor:result.nextCursor||null,newestCursor:null};
 }

 async download(url){if(this.mediaFiles.has(url))return this.client.media.downloadEncrypted({file:this.mediaFiles.get(url)});return this.client.media.download({contentUri:url})}
 async request(endpoint,method='GET',body={}){
  const u=new URL(endpoint,'http://chord.local'),p=u.pathname,q=u.searchParams;
  if(p==='/v1/accounts')return [...new Map([...this.chats.values()].map(c=>[c.accountID,{accountID:c.accountID,network:c.network}])).values()];
  if(p==='/v1/chats'||p==='/v1/chats/search'){
   if(method==='POST'){const result=await this.client.rooms.create({invite:body.participantIDs,isDirect:body.type==='single',name:body.title,preset:'private_chat',initialState:[{type:'m.room.encryption',stateKey:'',content:{algorithm:'m.megolm.v1.aes-sha2'}}]});await this.refreshRooms();if(body.messageText)await this.client.messages.send({roomId:result.roomId,text:body.messageText});return this.getChat(result.roomId)}
   if(Date.now()-(this.lastRoomRefresh||0)>5000)await this.refreshRooms();
   let rooms=[...this.chats.values()].filter(c=>!q.has('accountIDs')||q.getAll('accountIDs').includes(c.accountID));
   if(q.get('query'))rooms=rooms.filter(c=>conversationMatches(c.title,q.get('query')));if(q.get('type')&&q.get('type')!=='any')rooms=rooms.filter(c=>c.type===q.get('type'));if(q.get('unreadOnly')==='true')rooms=rooms.filter(c=>c.unreadCount||c.isMarkedUnread);if(q.get('inbox'))rooms=rooms.filter(c=>q.get('inbox')==='archive'?c.isArchived:!c.isArchived);
   const only=new Set(q.getAll('onlyRoom'));if(only.size)rooms=rooms.filter(room=>only.has(room.id));
   const excluded=new Set(q.getAll('excludeRoom'));if(excluded.size)rooms=rooms.filter(room=>!excluded.has(room.id));
   rooms=rooms.map(c=>roomListing(c,this.timelines.get(c.id)));
   const compare=(a,b)=>((Date.parse(b.lastActivity)||0)-(Date.parse(a.lastActivity)||0))||a.id.localeCompare(b.id);
   rooms.sort(compare);
   const cursor=q.get('cursor'),limit=Math.max(1,Math.min(200,Math.trunc(Number(q.get('limit')))||200));
   let offset=0;
   if(cursor?.startsWith('[')){
    let anchor;try{anchor=JSON.parse(cursor)}catch{}
    if(!Array.isArray(anchor)||anchor.length!==2||anchor.some(x=>typeof x!=='string'))throw Object.assign(new Error('Invalid Matrix inbox cursor'),{status:400});
    const [lastActivity,id]=anchor;
    const index=rooms.findIndex(room=>compare(room,{lastActivity,id})>0);
    offset=index<0?rooms.length:index;
   }else if(cursor)offset=Math.max(0,Math.trunc(Number(cursor))||0);
   const result=page(rooms,limit,offset);
   const last=result.items.at(-1);
   result.oldestCursor=result.hasMore&&last?JSON.stringify([last.lastActivity||'',last.id]):null;
   if(!cursor){
    const pins=new Set(q.getAll('includeRoom')),visible=new Set(result.items.map(room=>room.id));
    result.items.push(...rooms.filter(room=>pins.has(room.id)&&!visible.has(room.id)));
   }
   return result;
  }
  if(p==='/v1/messages/search'){
   const text=(q.get('query')||'').toLowerCase(),items=[...this.timelines.values()].flat().filter(m=>m.text?.toLowerCase().includes(text)&&(!q.has('accountIDs')||q.getAll('accountIDs').includes(m.accountID))).sort((a,b)=>new Date(b.timestamp)-new Date(a.timestamp));return {...page(items.map(m=>({...m,conversation:this.chats.get(m.chatID)})),Math.min(20,Number(q.get('limit'))||20),Number(q.get('cursor'))||0),scope:'Messages synced or fetched by Chord. Encrypted history search expands as history is loaded.'};
  }
  if(p==='/v1/assets/upload/base64'&&method==='POST'){
   const bytes=Buffer.from(body.content,'base64');if(bytes.length>20*1024*1024)throw new Error('Attachments must be at most 20 MB');const id=randomBytes(16).toString('hex');this.uploads.set(id,{bytes,name:body.fileName,mime:body.mimeType,at:Date.now()});for(const [k,v] of this.uploads)if(Date.now()-v.at>3600000)this.uploads.delete(k);return {uploadID:id,fileName:body.fileName,mimeType:body.mimeType,fileSize:bytes.length};
  }
  if(p==='/v1/chats/start'&&method==='POST'){if(!body.user?.id)throw new Error('Use a complete Matrix user ID for direct Matrix chats');const r=await this.client.rooms.openDM({userId:body.user.id});await this.refreshRooms();return this.getChat(r.roomId)}
  const match=p.match(/^\/v1\/chats\/([^/]+)(?:\/messages(?:\/([^/]+)(?:\/reactions(?:\/([^/]+))?)?)?|\/(archive|read|unread|reminders))?$/);
  if(match){
   const roomId=decodeURIComponent(match[1]),eventId=match[2]&&decodeURIComponent(match[2]),key=match[3]&&decodeURIComponent(match[3]),action=match[4];
   if(action){const c=this.chats.get(roomId)||await this.getChat(roomId);
    if(action==='archive'){c.isArchived=body.archived??true;await this.client.accountData.setRoom({roomId,eventType:'org.chord.chat',content:{archived:c.isArchived}})}
    else if(action==='unread'||action==='read'){
     const unread=action==='unread';let id=body.messageID;
     // Unopened rooms may have no local timeline, or only older fetched history.
     // Advance the receipt to the current room head rather than clearing only a badge.
     if(!unread&&!id){const page=await this.raw('GET',`/_matrix/client/v3/rooms/${enc(roomId)}/messages`,undefined,{dir:'b',limit:'1'});id=page.chunk?.[0]?.event_id}
     await this.client.accountData.setRoom({roomId,eventType:'m.marked_unread',content:{unread}});
     if(!unread&&id)await this.client.messages.markRead({roomId,eventId:id});
     // Room discovery may replace the object while either network request awaits.
     // Apply the result to the currently stored room, not just the captured object.
     const current=this.chats.get(roomId)||c;
     const state={unreadCount:unread?1:0,isMarkedUnread:unread,localMarkedUnread:unread,localReadAt:unread?0:Date.now(),readHighlightBaseline:unread?0:current.rawHighlightCount??current.highlightCount??0,...(!unread?{highlightCount:0}:{})};
     Object.assign(current,state);Object.assign(c,state);
    }
    else throw Object.assign(new Error('Reminders are not implemented by the independent transport'),{status:501});this.scheduleSave();return c;
   }
   if(p.includes('/reactions')){
    if(method==='POST'){const r=await this.client.reactions.send({roomId,eventId,key:body.reactionKey});const k=roomId+'|'+eventId;this.relationVersions.set(k,(this.relationVersions.get(k)||0)+1);const record=reactionRecord({id:r.eventId,reactionKey:body.reactionKey,participantID:this.account.userId});this.reactions.set(k,[...(this.reactions.get(k)||[]).filter(x=>x.id!==r.eventId),record]);this.relationCache.set(k,Date.now());this.scheduleSave();return {success:true,messageID:eventId,chatID:roomId,reactionKey:body.reactionKey,eventID:r.eventId}}
    if(method==='DELETE'){await this.client.reactions.redact({roomId,eventId,key});const k=roomId+'|'+eventId;this.relationVersions.set(k,(this.relationVersions.get(k)||0)+1);this.reactions.set(k,(this.reactions.get(k)||[]).filter(x=>!(x.reactionKey===key&&x.participantID===this.account.userId)));this.relationCache.set(k,Date.now());this.scheduleSave();return {success:true}}
   }
   if(eventId){
    if(method==='GET'){const {message}=await this.client.messages.get({roomId,eventId});if(!message)throw Object.assign(new Error('Message not found'),{status:404});return this.normalizeMessage(message)}
    if(method==='PUT'){const r=await this.client.messages.edit({roomId,eventId,text:body.text,...(body.mentions?{html:body.html,mentions:body.mentions}:{})});return {id:r.eventId,chatID:roomId,text:body.text}}
    if(method==='DELETE'){await this.client.messages.redact({roomId,eventId});return {success:true}}
   }
   if(p.endsWith('/messages')){
    if(method==='GET')return this.listMessages(roomId,q.get('cursor'),q.get('direction'),q.get('threadRoot'),q.get('fresh')==='true');
    if(method==='POST'){
     let threadRoot=body.threadRootID;
     if(threadRoot&&(typeof threadRoot!=='string'||!threadRoot.startsWith('$')))throw Object.assign(new Error('Invalid thread root'),{status:400});
     if(!threadRoot&&body.replyToMessageID&&this.chats.get(roomId)?.accountID==='slack'){
      const target=this.timelines.get(roomId)?.find(m=>m.id===body.replyToMessageID);
      const fetched=target?null:(await this.client.messages.get({roomId,eventId:body.replyToMessageID})).message;
      if(!target&&!fetched)throw Object.assign(new Error('Reply target is unavailable'),{status:404});
      const message=target||this.normalizeMessage(fetched);
      threadRoot=message.threadRootID||message.id;
     }
     let r;if(body.attachment){const upload=this.uploads.get(body.attachment.uploadID);if(!upload)throw new Error('Attachment upload expired');if(body.replyToMessageID)throw new Error('Replies with attachments are not yet supported by the independent transport. Send the text reply or attachment separately.');r=await this.client.messages.sendMedia({roomId,bytes:upload.bytes,filename:upload.name,contentType:upload.mime,caption:body.text,threadRoot,kind:upload.mime?.startsWith('image/')?'image':upload.mime?.startsWith('video/')?'video':upload.mime?.startsWith('audio/')?'audio':'file'});this.uploads.delete(body.attachment.uploadID)}else{if(!body.text?.trim())throw new Error('Message is empty');r=await this.client.messages.send({roomId,text:body.text,replyTo:body.replyToMessageID,threadRoot,...(body.mentions?{html:body.html,mentions:body.mentions}:{})})}return {chatID:roomId,pendingMessageID:r.eventId};
    }
   }
   if(method==='GET')return this.getChat(roomId);
  }
  throw Object.assign(new Error('This endpoint is not supported by the independent Matrix transport'),{status:501});
 }
}
let instance,boot;
export async function getMatrix({config,dataDir}){
 if(instance)return instance;
 if(boot)return boot;
 boot=(async()=>{
  const {createMatrixClient}=await import('./vendor/pickle/packages/pickle/dist/node.js');
  const store=await openMatrixStore(dataDir);
  await mkdir(path.join(dataDir,'matrix-crypto'),{recursive:true,mode:0o700});
  const client=createMatrixClient({account:config.matrixAccount,store,pickleKey:config.pickleKey,recoveryKey:config.recoveryKey,logger:(level,message)=>{if(level==='error')console.error('Matrix:',message)}});
  const archive=new ArchiveStore(path.join(dataDir,'archive.sqlite'),{namespace:accountNamespace(config)});
  const provider=new MatrixProvider(client,config.matrixAccount,{dataDir,archive});await provider.start().catch(async e=>{await client.close().catch(()=>{});store.close();archive.close();throw e});provider.store=store;instance=provider;return provider;
 })().catch(e=>{boot=null;throw e});return boot;
}
export function checkMatrixSendIdentity(account,identity){
 if(identity&&JSON.stringify([account.homeserver,account.userId])!==identity){
  throw Object.assign(new Error('The active Matrix account changed. Restart the Chord adapter before rescheduling.'),{status:409});
 }
}
export async function matrixRequest(context,endpoint,method,body,identity){
 const provider=await getMatrix(context);
 checkMatrixSendIdentity(provider.account,identity);
 return provider.request(endpoint,method,body);
}
export async function closeMatrix(){const provider=instance||await boot?.catch(()=>null);if(!provider)return;provider.closing=true;await provider.activityRepair;clearTimeout(provider.flushTimer);if(provider.subscription)await provider.subscription.stop();await provider.client.close();clearTimeout(provider.flushTimer);await provider.save();provider.store?.close();provider.archive?.close();instance=null;boot=null;}
