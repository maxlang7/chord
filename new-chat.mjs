// Starts direct and group chats through the local bridges. Every dependency is
// injected so tests never reach a real network.
const fail=(message,status=400)=>Object.assign(new Error(message),{status});
const enc=encodeURIComponent;
const LIMITS={whatsapp:{maxPeople:1023,canName:true},slack:{maxPeople:8,canName:false},discord:{maxPeople:9,canName:true}};
const NAMES={whatsapp:'WhatsApp',slack:'Slack',discord:'Discord'};
const NAME_BYTES=100;

// WhatsApp requires a country code; without one a number is ambiguous.
export function phoneNumber(query){
 const text=String(query||'').trim();
 if(!/^\+[\d\s().-]+$/.test(text))return null;
 const digits=text.replace(/\D/g,'');
 return /^[1-9]\d{7,14}$/.test(digits)?digits:null;
}
export function groupName(name,people){
 const given=String(name||'').replace(/[\x00-\x1f\x7f]/g,' ').trim();
 if(given){
  if(Buffer.byteLength(given)>NAME_BYTES)throw fail('Use a shorter group name.');
  return given;
 }
 let result='';
 for(const person of people){
  const next=(result?result+', ':'')+person.split(/\s+/)[0];
  if(Buffer.byteLength(next)>NAME_BYTES)break;
  result=next;
 }
 return result||'New group';
}

export class NewChat{
 constructor({config,call,directory,openRoom}){Object.assign(this,{config,call,directory,openRoom})}
 bridges(){return (this.config().bridges||[]).filter(b=>LIMITS[b.id])}
 async accounts(){
  await this.directory.refresh();
  const lists=await Promise.all(this.bridges().map(async bridge=>{
   const base={network:bridge.id,...LIMITS[bridge.id]};
   try{
    if(bridge.id==='discord'){
     const info=await this.call('discord','/v1/ping','GET',undefined,8000);
     const session=info.Discord||info.discord||info;
     return [{...base,id:'discord',accountKey:'discord',name:'Discord',connected:session.logged_in===true&&session.connected!==false}];
    }
    const info=await this.call(bridge.id,'/v3/whoami','GET',undefined,8000);
    const logins=info.logins||[];
    return logins.map(login=>{
     const team=bridge.id==='slack'?login.id.split('-')[0].toUpperCase():null;
     const accountKey=team?'slack:'+team:bridge.id;
     const name=team?this.directory.catalog.slackWorkspaces?.get(accountKey)||'Slack':logins.length>1?`WhatsApp ${login.name||login.id}`:'WhatsApp';
     return {...base,id:bridge.id+':'+login.id,accountKey,name,connected:(login.state_event||login.state?.state_event)==='CONNECTED'};
    });
   }catch{return [{...base,id:bridge.id,accountKey:bridge.id,name:NAMES[bridge.id],connected:false}]}
  }));
  return {items:lists.flat()};
 }
 account(id){
  const [network,...rest]=String(id||'').split(':'),login=rest.join(':');
  if(!LIMITS[network]||!this.bridges().some(b=>b.id===network)||(network!=='discord'&&!login))throw fail('Choose a connected account.');
  return {network,login,query:login?'?login_id='+enc(login):'',team:network==='slack'?login.split('-')[0].toLowerCase():null};
 }
 belongs(account,key){
  const match=/^@(whatsapp|slack|discord)_([^:]+):chord\.local$/.exec(key||'');
  return !!match&&match[1]===account.network&&(!account.team||match[2].startsWith(account.team+'-'));
 }
 present(account,key,{name,detail='',aliases}={}){
  if(!this.belongs(account,key)||this.directory.catalog.selfIds.has(key))return null;
  const person=this.directory.book.observe({key,name,source:account.network,rank:55,aliases:aliases||[]});
  const known=this.directory.book.name(key,name);
  const identity=person?.identities.find(i=>i.key===key);
  if(identity?.isBot)return null;
  return {id:key,name:known||detail||'Unknown contact',detail,contactID:person?.id||null,lastInteractionAt:person?.lastInteractionAt||0};
 }
 fromBridge(account,contact){
  const aliases=(contact.identifiers||[]).filter(i=>i.startsWith('tel:'));
  return this.present(account,contact.mxid,{name:contact.name,detail:aliases[0]?.slice(4)||'',aliases});
 }
 async people(id,query='',remote=false){
  const account=this.account(id),wanted=query.trim().toLowerCase();
  await this.directory.refresh();
  let found=[];
  if(account.network==='discord'){
   let friends;
   try{friends=await this.call('discord','/v1/friends','GET',undefined,20000)}
   // An older running bridge answers unknown routes with plain text.
   catch(e){throw e instanceof SyntaxError||e.status===404?fail('Update Chord’s Discord bridge to start Discord chats.',503):e}
   found=friends.items.map(f=>this.present(account,f.mxid,{name:f.name,detail:f.username}));
  }else if(account.network==='whatsapp'){
   // Search also covers people met in groups, who are not saved contacts.
   const [saved,met]=await Promise.all([
    this.call('whatsapp','/v3/contacts'+account.query,'GET',undefined,20000),
    wanted?this.call('whatsapp','/v3/search_users'+account.query,'POST',{query:wanted},20000):{},
   ]);
   found=[...(saved.contacts||[]),...(met.results||[])].map(c=>this.fromBridge(account,c));
  }else{
   found=this.directory.book.list().flatMap(person=>person.identities.filter(i=>this.belongs(account,i.key)).map(i=>this.present(account,i.key,{detail:i.handle||''})));
   if(remote)found.push(...((await this.call('slack','/v3/search_users'+account.query,'POST',{query:query.trim()},30000)).results||[]).map(c=>{const person=this.fromBridge(account,c);return person&&{...person,remote:true}}));
  }
  const unique=new Map();
  for(const person of found)if(person?.id&&(person.remote||!unique.has(person.id)))unique.set(person.id,person);
  const digits=wanted.replace(/\D/g,'');
  let items=[...unique.values()].filter(p=>!wanted||p.remote||[p.name,p.detail].some(s=>s.toLowerCase().includes(wanted))||(digits.length>3&&p.detail.replace(/\D/g,'').includes(digits)));
  items.sort((a,b)=>b.lastInteractionAt-a.lastInteractionAt||a.name.localeCompare(b.name));
  items=items.slice(0,200).map(({lastInteractionAt,remote:_,...person})=>person);
  const number=account.network==='whatsapp'?phoneNumber(query):null;
  if(number&&!items.some(p=>p.detail.replace(/\D/g,'')===number))items.unshift({id:'tel:+'+number,name:'+'+number,detail:'Phone number',contactID:null});
  await this.directory.book.save();
  return {items};
 }
 async create({account:id,people,name}={}){
  const account=this.account(id),{maxPeople,canName}=LIMITS[account.network];
  if(!Array.isArray(people)||people.some(p=>typeof p!=='string'))throw fail('Choose who to add.');
  const chosen=[...new Set(people)];
  if(!chosen.length)throw fail('Choose at least one person.');
  if(chosen.length>maxPeople)throw fail(`${NAMES[account.network]} allows up to ${maxPeople} other people.`);
  await this.directory.refresh();
  const members=[];
  // Check every phone number before creating anything.
  for(const person of chosen){
   const number=account.network==='whatsapp'&&person.startsWith('tel:')?phoneNumber(person.slice(4)):null;
   if(number){
    const match=await this.call('whatsapp','/v3/resolve_identifier/'+enc('+'+number)+account.query);
    members.push({key:match.mxid,name:match.name||'+'+number});
   }else members.push({key:person,name:this.directory.book.name(person)||''});
  }
  if(members.some(m=>!this.belongs(account,m.key)))throw fail('Everyone in a chat must be on the selected account.');
  const unique=[...new Map(members.map(m=>[m.key,m])).values()];
  if(unique.some(m=>this.directory.catalog.selfIds.has(m.key)))throw fail('You are already included in the chat.');
  const group=unique.length>1,title=group&&canName?groupName(name,account.network==='whatsapp'?unique.map(m=>m.name).filter(Boolean):[]):'';
  let result;
  try{
   if(account.network==='discord'){
    result=await this.call('discord','/v1/private-channels','POST',{recipients:unique.map(m=>/^@discord_(\d+):/.exec(m.key)?.[1]),name:String(name||'').trim()?title:''},100000);
   }else if(group){
    result=await this.call(account.network,'/v3/create_group/group'+account.query,'POST',{participants:unique.map(m=>m.key),...(title?{name:{name:title}}:{})},100000);
   }else{
    const dm=await this.call(account.network,'/v3/create_dm/'+enc(unique[0].key)+account.query,'POST',{},100000);
    result={mxid:dm.dm_room_mxid};
   }
  }catch(e){
   if(e.name==='TimeoutError')throw fail(`${NAMES[account.network]} did not answer in time. The chat may exist, so check your inbox before trying again.`,504);
   throw e;
  }
  if(!result.mxid?.startsWith('!'))throw fail('The chat was created, but Chord could not open it. Check your inbox.',502);
  const failed=Object.keys(result.failed_participants||{}).map(p=>{
   const key=`@${account.network}_${p}:chord.local`;
   return this.directory.book.name(key)||unique.find(m=>m.key===key)?.name||'someone';
  });
  const warning=failed.length?`Could not add ${failed.join(', ')}. They may only allow contacts to add them.`:result.warning||'';
  return {conversation:await this.openRoom(result.mxid,{network:account.network,title:title||unique.map(m=>m.name).filter(Boolean).join(', ')||'New chat'}),warning};
 }
}
