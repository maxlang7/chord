import test from 'node:test';
import assert from 'node:assert/strict';
import {NewChat,groupName,phoneNumber} from '../new-chat.mjs';
import {ContactBook} from '../contacts.mjs';

function setup(responses={}){
 const book=new ContactBook('/nonexistent');book.save=async()=>{};
 const directory={book,refresh:async()=>{},catalog:{selfIds:new Set(['@slack_t1-ume:chord.local']),slackWorkspaces:new Map([['slack:T1','Lab']])}};
 const calls=[],opened=[];
 const call=async(network,endpoint,method='GET',body)=>{
  calls.push({network,endpoint,method,body});
  const response=responses[network+' '+endpoint.split('?')[0]];
  if(response instanceof Error)throw response;
  if(!response)throw new Error('Unexpected call '+network+' '+endpoint);
  return response;
 };
 const config=()=>({bridges:['whatsapp','slack','discord'].map(id=>({id}))});
 const chat=new NewChat({config,call,directory,openRoom:async(id,room)=>{opened.push({id,room});return {id:'matrix:'+id}}});
 return {chat,calls,opened,book};
}
const created=calls=>calls.filter(c=>c.method==='POST');

test('accounts list each Slack workspace and keep an offline bridge visible',async()=>{
 const {chat}=setup({'slack /v3/whoami':{logins:[{id:'T1-UME',state_event:'CONNECTED'},{id:'T2-UME',state_event:'BAD_CREDENTIALS'}]},'whatsapp /v3/whoami':new Error('down'),'discord /v1/ping':{Discord:{logged_in:true,connected:true}}});
 const {items}=await chat.accounts();
 assert.deepEqual(items.map(a=>[a.id,a.name,a.connected]),[['whatsapp','WhatsApp',false],['slack:T1-UME','Lab',true],['slack:T2-UME','Slack',false],['discord','Discord',true]]);
});

test('Slack people stay inside the workspace and exclude yourself and bots',async()=>{
 const {chat,calls,book}=setup({'slack /v3/search_users':{results:[{mxid:'@slack_t1-u9:chord.local',name:'Remote Match'}]}});
 book.observe({key:'@slack_t1-u1:chord.local',name:'Alex',source:'slack'});
 book.observe({key:'@slack_t2-u2:chord.local',name:'Alex Elsewhere',source:'slack'});
 book.observe({key:'@slack_t1-ume:chord.local',name:'Alex Me',source:'slack'});
 book.observe({key:'@slack_t1-ubot:chord.local',name:'Alex Bot',source:'slack',isBot:true});
 assert.deepEqual((await chat.people('slack:T1-UME','alex')).items.map(p=>p.name),['Alex']);
 assert.equal(calls.length,0);
 assert.deepEqual((await chat.people('slack:T1-UME','alex',true)).items.map(p=>p.name),['Alex','Remote Match']);
 assert.match(calls[0].endpoint,/login_id=T1-UME/);
});

test('WhatsApp offers a typed international number',async()=>{
 const {chat}=setup({'whatsapp /v3/contacts':{contacts:[{mxid:'@whatsapp_lid-123456789012:chord.local',name:'Sam',identifiers:['tel:+14125550100']}]},'whatsapp /v3/search_users':{results:[]}});
 assert.deepEqual((await chat.people('whatsapp:1','+1 412 555 0199')).items.map(p=>p.id),['tel:+14125550199']);
 assert.deepEqual((await chat.people('whatsapp:1','+1 (412) 555-0100')).items.map(p=>p.name),['Sam']);
 assert.equal(phoneNumber('412 555 0100'),null);
});

test('an outdated Discord bridge asks for an update',async()=>{
 const {chat}=setup({'discord /v1/friends':new SyntaxError('Unexpected token')});
 await assert.rejects(chat.people('discord'),/Update Chord’s Discord bridge/);
});

test('each network receives its own group request and opens the new room',async()=>{
 const {chat,calls,opened}=setup({'slack /v3/create_group/group':{mxid:'!s:chord.local'},'discord /v1/private-channels':{mxid:'!d:chord.local'},'whatsapp /v3/create_group/group':{mxid:'!w:chord.local',failed_participants:{2222222:{}}},'whatsapp /v3/resolve_identifier/%2B14125550199':{mxid:'@whatsapp_2222222:chord.local',name:'Pat Doe'}});
 const slack=['@slack_t1-u1:chord.local','@slack_t1-u2:chord.local'];
 await chat.create({account:'slack:T1-UME',people:[...slack,slack[0]],name:'Ignored'});
 assert.deepEqual(created(calls)[0].body,{participants:slack});
 await chat.create({account:'discord',people:['@discord_1:chord.local','@discord_2:chord.local'],name:' Rides '});
 assert.deepEqual(created(calls)[1].body,{recipients:['1','2'],name:'Rides'});
 const result=await chat.create({account:'whatsapp:1',people:['@whatsapp_1111111:chord.local','tel:+14125550199'],name:'Dinner'});
 assert.deepEqual(created(calls)[2].body,{participants:['@whatsapp_1111111:chord.local','@whatsapp_2222222:chord.local'],name:{name:'Dinner'}});
 assert.match(result.warning,/Pat Doe/);
 assert.deepEqual(opened.map(o=>o.id),['!s:chord.local','!d:chord.local','!w:chord.local']);
});

test('one person opens a direct chat',async()=>{
 const {chat,calls}=setup({'slack /v3/create_dm/%40slack_t1-u1%3Achord.local':{dm_room_mxid:'!dm:chord.local'}});
 assert.equal((await chat.create({account:'slack:T1-UME',people:['@slack_t1-u1:chord.local']})).conversation.id,'matrix:!dm:chord.local');
 assert.equal(calls.length,1);
});

test('invalid groups never reach a network',async()=>{
 const {chat,calls}=setup();
 const people=n=>Array.from({length:n},(_,i)=>`@slack_t1-u${i}:chord.local`);
 await assert.rejects(chat.create({account:'slack:T1-UME',people:[]}),/at least one/);
 await assert.rejects(chat.create({account:'slack:T1-UME',people:people(9)}),/up to 8/);
 await assert.rejects(chat.create({account:'slack:T1-UME',people:['@slack_t2-u1:chord.local','@slack_t1-u1:chord.local']}),/selected account/);
 await assert.rejects(chat.create({account:'slack:T1-UME',people:['@slack_t1-ume:chord.local']}),/already included/);
 await assert.rejects(chat.create({account:'matrix:x',people:people(2)}),/connected account/);
 assert.equal(calls.length,0);
});

test('a timeout warns against creating the group twice',async()=>{
 const {chat,calls}=setup({'slack /v3/create_group/group':Object.assign(new Error('timed out'),{name:'TimeoutError'})});
 await assert.rejects(chat.create({account:'slack:T1-UME',people:['@slack_t1-u1:chord.local','@slack_t1-u2:chord.local']}),/may exist/);
 assert.equal(calls.length,1);
});

test('unnamed WhatsApp groups use first names within the length limit',()=>{
 assert.equal(groupName('',['Alex Chen','Sam Roe']),'Alex, Sam');
 assert.ok(Buffer.byteLength(groupName('',Array(80).fill('Alexandria')))<=100);
 assert.throws(()=>groupName('é'.repeat(51),[]),/shorter/);
});
