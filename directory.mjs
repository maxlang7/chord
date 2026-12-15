import {ContactBook,phoneIdentity,mailbox,text,usableName} from './contacts.mjs';
import {readContactCatalog} from './contact-catalog.mjs';

// Workspace custom emoji are keyed by the shortcode people type, and only when
// the bridge has already stored an mxc image. Time ranges such as 7:30-4:00
// contain a colon pair and must stay text unless that name is a real emoji.
export function messageEmotes(text, emoji){
 if(!emoji)return [];
 const found=[],seen=new Set();
 for(const match of String(text||'').matchAll(/:([A-Za-z0-9_+-]{1,64}):/g)){
  const name=match[1],mxc=emoji.get(name);
  if(!mxc||seen.has(name))continue;
  seen.add(name);found.push({name,mxc});
 }
 return found;
}
export class Directory{
 constructor(book,{blue,config}){this.book=book;this.blue=blue;this.config=config;this.refreshed=0;this.catalog={rooms:new Map(),selfIds:new Set(),errors:[]};this.profiles=new Map();this.conversations=new Map()}
 static async open(dataDir,options){return new Directory(await new ContactBook(dataDir).load(),options)}
 async refresh(force=false){
  if(!force&&Date.now()-this.refreshed<60000)return;
  if(this.refreshing)return this.refreshing;
  this.refreshing=(async()=>{
   const catalog=readContactCatalog(this.book.dataDir,this.config().matrixAccount?.userId);this.catalog=catalog;
   for(const entry of catalog.identities)this.book.observe(entry);
   this.phoneRefresh=(async()=>{try{for(const p of await this.blue('ListContacts','uu',[2000,0])){
    const aliases=[...(p.phones||[]).map(phoneIdentity),...(p.emails||[]).map(e=>mailbox(e).key)].filter(Boolean);
    if(aliases.length)this.book.observe({key:aliases[0],aliases:aliases.slice(1),name:p.name,source:'iphone',rank:100,personal:true});
   }}catch(e){catalog.errors.push({source:'phone contacts',error:e.code||e.name})}await this.book.save()})().catch(()=>{});
   for(const room of catalog.rooms.values())if(room.direct&&room.otherUser){const p=this.book.person(room.otherUser),stamp=room.activity?.lastMessageAt;if(p&&stamp&&stamp>(p.lastInteractionAt||0)){p.lastInteractionAt=stamp;this.book.dirty=true}}
   this.refreshed=Date.now();await this.book.save();
  })().finally(()=>{this.refreshing=null});return this.refreshing;
 }
 observeMail(from){const entry=mailbox(from);if(!entry.key)return null;return this.book.observe({...entry,source:'email',rank:40})}
 selfProfileIdentity(roomID){
  const room=this.catalog.rooms.get(roomID);
  if(!room||!['discord','slack','whatsapp'].includes(room.network))return null;
  const prefix='@'+room.network+'_';
  const ids=[...this.catalog.selfIds].filter(id=>id.startsWith(prefix));
  const loginId=id=>id.slice(prefix.length).split(':')[0].toLowerCase();
  const exact=ids.find(id=>room.receiver&&loginId(id)===room.receiver.toLowerCase());
  if(exact)return exact;
  if(room.network==='slack'){
   const workspace=room.workspaceID?.toLowerCase();
   const matches=ids.filter(id=>workspace&&loginId(id).startsWith(workspace+'-'));
   return matches.length===1?matches[0]:null;
  }
  if(room.network==='whatsapp'){
   const phones=ids.filter(id=>!loginId(id).startsWith('lid-'));
   return phones.length===1?phones[0]:ids.length===1?ids[0]:null;
  }
  return ids.length===1?ids[0]:null;
 }
 composerDetails(roomID,details,nicknames={}){
  const room=this.catalog.rooms.get(roomID);
  const participants=details.participants||{};
  const items=(participants.items||[]).map(member=>{
   const person=this.book.person(member.id);
   const roomName=room?.direct&&room.otherUser===member.id?room.title:null;
   const name=nicknames[member.id]||person?.customName||roomName||member.fullName;
   const aliases=[member.fullName,person?.customName,...(person?.identities||[]).flatMap(identity=>[identity.name,identity.handle])]
    .filter(alias=>typeof alias==='string'&&alias&&alias!==name&&alias!==member.id);
   return {...member,fullName:name,aliases:[...new Set(aliases)]};
  });
  const slack=room?.network==='slack'?this.catalog.slackEmojiCatalog?.get(room.workspaceID):null;
  const discord=room?.network==='discord'?this.catalog.discordEmoji?.get(room.serverID):null;
  const customEmoji=slack?[...slack].map(([name,{mxc,url}])=>({name,mxc,thumbnail:!!url}))
   :[...(discord||[])].map(([name,mxc])=>({name,mxc}));
  return {...details,participants:{...participants,items},customEmoji};
 }
 senderKey(message,source){
  if(source.startsWith('mail:'))return mailbox(message.from||message.senderName).key;
  if(source==='iphone')return phoneIdentity(message.senderID||message.address)||message.senderID;
  return message.senderID;
 }
 senderDetails(message,source){
  const key=this.senderKey(message,source);
  if(key&&!this.book.person(key))this.book.observe({key,source,name:usableName(message.senderName)?message.senderName:null});
  const resolved=this.book.name(key,message.senderName);
  const isSender=!!message.isSender||this.catalog.selfIds.has(key)||!!(key&&key===this.config().matrixAccount?.userId);
  const fallback=source==='iphone'?'Phone contact':source==='slack'?'Slack contact':source==='discord'?'Discord contact':'Unknown contact';
  return {isSender,senderName:isSender?'You':resolved||fallback,senderContactID:this.book.person(key)?.id||null,contactResolved:!!resolved};
 }
 enrichConversation(c){
  const room=this.catalog.rooms.get(c.remoteId);
  const self=this.catalog.selfIds;
  const keys=[...(room?.otherUser?[room.otherUser]:[]),...(room?.avatarMembers||[]),...(c.participants||[])].filter(k=>!self.has(k)&&!/^@(slack|discord|whatsapp)bot:chord\.local$/.test(k));
  if(c.kind==='phone')keys.push(...(c.participants||[]).map(phoneIdentity).filter(Boolean));
  if(c.kind==='email'){
   const p=this.observeMail(c.from||'');if(p)keys.push(p.identities.find(i=>i.source==='email')?.key);
   const address=mailbox(c.from||'').key?.slice(7)||'';
   c.signals={...c.signals,automated:/^(no[._-]?reply|donotreply|notifications?|news(letter)?|marketing|updates?|digest|info|support|receipts?|billing|orders?|alerts?)\b/i.test(address.split('@')[0])||c.automated===true};
  }
  const contactIDs=[...new Set(keys.map(k=>this.book.person(k)?.id).filter(Boolean))];
  const direct=room?.direct??(c.kind==='phone'?!c.blue?.is_group:c.kind==='email'||c.direct===true);
  const other=room?.otherUser||keys.find(k=>!k.includes('bot:'));
  const resolved=this.book.name(other);
  if(direct){const stamp=room?.activity?.lastMessageAt||Date.parse(c.timestamp)||0;for(const id of contactIDs){const p=this.book.data.people[id];if(p&&stamp>(p.lastInteractionAt||0)){p.lastInteractionAt=stamp;this.book.dirty=true}}}
  const avatarContacts=!direct&&['slack','discord','whatsapp'].includes(c.source)
   ? contactIDs.map(id=>this.book.data.people[id]).filter(p=>p&&!p.identities.some(i=>i.isBot)&&!/[（(]bot[）)]\s*$/i.test(this.book.present(p).name)).slice(0,3).map(p=>({id:p.id,name:this.book.present(p).name})) : [];
  const accountKey=c.source==='slack'?(room?.workspaceID?`slack:${room.workspaceID}`:c.accountKey||'slack'):(c.source||'matrix');
  const accountName=c.source==='slack'?(room?.workspaceName||c.accountName||null):null;
  const catalogActivity=room?.activity;
  const channelActivity=Date.parse(c.lastActivity);
  const timestamp=Number.isFinite(channelActivity)?channelActivity:Math.max(catalogActivity?.lastMessageAt||0,Date.parse(c.timestamp)||0);
  const ownPreview=c.previewIsSender===true||Boolean(c.previewSenderID&&(self.has(c.previewSenderID)||c.previewSenderID===this.config().matrixAccount?.userId));
  const previewSenderName=ownPreview?'You':this.book.name(c.previewSenderID,c.previewSenderName)||c.previewSenderName||'';
  const previewMessage=c.previewMessage?{...c.previewMessage,...this.senderDetails(c.previewMessage,c.source||'matrix')}:undefined;
  const enriched={...c,previewMessage,avatarContacts,previewSenderName,serverID:room?.serverID||null,serverName:room?.serverName||null,accountKey,accountName,channelID:room?.portalId||null,channelName:room?.title||null,...(catalogActivity?{activity:{...catalogActivity,lastMessageAt:timestamp}}:{}),direct,groupDM:!!room?.groupDM,contactIDs,knownContact:contactIDs.some(id=>{const p=this.book.data.people[id];return p?.customName||p?.favorite||p?.identities.some(i=>i.source!=='email')}),isBot:direct&&!!this.book.person(other)?.identities.some(i=>i.isBot),title:direct&&resolved&&c.kind!=='email'?resolved:c.title,...(Number.isFinite(channelActivity)||catalogActivity?.lastMessageAt?{timestamp:new Date(timestamp).toISOString()}:{})};this.conversations.set(c.id,enriched);return enriched;
 }
 async profile(key){
  if(!/^@[^:]+:chord\.local$/.test(key)||this.profiles.get(key)>Date.now())return;
  this.profiles.set(key,Date.now()+600000);
  const a=this.config().matrixAccount;if(!a)return;
  try{const r=await fetch(new URL('/_matrix/client/v3/profile/'+encodeURIComponent(key),a.homeserver),{headers:{Authorization:'Bearer '+a.accessToken},signal:AbortSignal.timeout(5000)});if(r.ok){const p=await r.json();if(p.displayname)this.book.observe({key,name:p.displayname,rank:60})}}catch{}
 }
 async enrichMessages(items,conversation){
  const source=conversation.source||conversation.accountID||'matrix';
  const keyFor=m=>this.senderKey(m,source);
  const reactionIDs=items.flatMap(m=>(m.reactions||[]).map(r=>r?.participantID).filter(id=>id&&!this.catalog.selfIds.has(id)&&!this.book.name(id)));
  const unknown=[...new Set([...items.filter(m=>!m.isSender&&!this.book.name(keyFor(m))).map(keyFor),...reactionIDs].filter(Boolean))];
  if(!this.profileWork)this.profileWork=(async()=>{for(let i=0;i<unknown.length;i+=4)await Promise.all(unknown.slice(i,i+4).map(k=>this.profile(k)));await this.book.save()})().catch(()=>{}).finally(()=>{this.profileWork=null});
  const mentionMap=new Map();
  for(const p of this.book.list())for(const i of p.identities){const match=i.key.match(/^@(slack|discord)_(.+):chord\.local$/);if(match){const remote=match[1]==='slack'?match[2].split('-').at(-1):match[2];const key=remote.toLowerCase();const prev=mentionMap.get(key);mentionMap.set(key,prev&&prev!==p.name?null:p.name)}}
  const participantName=id=>{if(!id)return null;if(this.catalog.selfIds.has(id))return 'You';return this.book.name(id)};
  const emoji=source==='slack'?this.catalog.slackEmoji?.get(conversation.workspaceID):null;
  const result=items.map(m=>{
   if(source.startsWith('mail:'))this.observeMail(m.from||m.senderName);
   const reactions=Array.isArray(m.reactions)?m.reactions.map(r=>{const name=participantName(r?.participantID);return name?{...r,participantName:name}:r}):m.reactions;
   const text=String(m.text||'').replace(/<@!?([a-zA-Z0-9]+)>/g,(whole,id)=>mentionMap.get(id.toLowerCase())?'@'+mentionMap.get(id.toLowerCase()):whole);
   const emotes=messageEmotes(text, emoji);
   return {...m,...this.senderDetails(m,source),reactions,text,...(emotes.length?{emotes}:{})};
  });
  const spoken=new Map();
  for(const m of result)if(m.senderID&&(m.isSender||m.contactResolved))spoken.set(m.senderID,m.senderName);
  for(const m of result)if(Array.isArray(m.reactions))m.reactions=m.reactions.map(r=>r.participantName||!spoken.get(r.participantID)?r:{...r,participantName:spoken.get(r.participantID)});
  await this.book.save();return result;
 }
}
