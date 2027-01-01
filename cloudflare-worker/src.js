import { neon } from "@neondatabase/serverless";

const json = (data, status=200) => new Response(JSON.stringify(data), {
  status, headers: {"content-type":"application/json; charset=utf-8", "access-control-allow-origin":"*", "access-control-allow-headers":"content-type,x-user-token,x-host-token", "access-control-allow-methods":"GET,POST,PATCH,DELETE,OPTIONS"}
});
const fail = (message,status=400) => json({error:message},status);
const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const code = (n=8) => Array.from(crypto.getRandomValues(new Uint8Array(n)), x=>alphabet[x%alphabet.length]).join("");
const now = () => new Date();
async function body(req) { try { return await req.json(); } catch { return {}; } }
function db(env) { const connectionString = env.HYPERDRIVE?.connectionString; if(!connectionString) throw new Error("Worker 未绑定 HYPERDRIVE；请检查 Production binding"); return neon(connectionString); }
async function user(sql, token) {
  if(!token) return null;
  const rows=await sql`SELECT player_uuid,display_name,profile FROM public.gc_players WHERE profile->>'token_hash' = ${await sha(token)} LIMIT 1`;
  return rows[0]||null;
}
async function sha(v) {
  const b=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(v));
  return Array.from(new Uint8Array(b),x=>x.toString(16).padStart(2,"0")).join("");
}
function publicPlayer(r, online=false) {
  const p=r.profile||{};
  return {uuid:r.player_uuid,name:r.display_name,avatarUrl:p.avatarUrl||"",online:!!online,edition:"Java",friendCode:p.friendCode||""};
}
function publicRoom(r, online=true) {
  const d=r.room_data||{};
  return {room_id:d.code||r.room_id,room_name:r.room_name,owner_uuid:r.host_uuid,owner_name:d.ownerName||"",game_version:d.gameVersion||"1.20.1",mod_loader:"Forge",online:!!online,ipv6:d.ipv6||"",ipv4:d.ipv4||"",port:d.port||25565,ipv6_port:d.ipv6Port||25565,ipv4_port:d.ipv4Port||25565,max_players:d.maxPlayers||8};
}
export default {
 async fetch(req,env) {
  if(req.method==="OPTIONS") return new Response(null,{status:204,headers:{"access-control-allow-origin":"*","access-control-allow-headers":"content-type,x-user-token,x-host-token","access-control-allow-methods":"GET,POST,PATCH,DELETE,OPTIONS"}});
  try {
   const sql=db(env), u=new URL(req.url), path=u.pathname, method=req.method;
   if(method==="POST" && path==="/users") {
    const b=await body(req), key=String(b.clientKey||""), token=String(b.token||""), name=String(b.name||"Minecraft玩家").trim().slice(0,32)||"Minecraft玩家";
    if(!/^(premium|offline):[0-9a-f-]{36}$/i.test(key)||token.length<32) return fail("身份信息无效");
    const id=key.split(":")[1].toLowerCase();
    const rows=await sql`SELECT player_uuid,profile FROM public.gc_players WHERE player_uuid=${id}::uuid LIMIT 1`;
    const hash=await sha(token);
    if(rows.length && rows[0].profile?.token_hash && rows[0].profile.token_hash!==hash) return fail("该身份已绑定其他凭据",403);
    const friendCode=rows[0]?.profile?.friendCode||code();
    const profile={...(rows[0]?.profile||{}),clientKey:key,token_hash:hash,friendCode,edition:"Java"};
    await sql`INSERT INTO public.gc_players(player_uuid,profile,display_name,online_mode) VALUES(${id}::uuid,${JSON.stringify(profile)}::jsonb,${name},${key.startsWith("premium:")}) ON CONFLICT(player_uuid) DO UPDATE SET display_name=EXCLUDED.display_name, profile=EXCLUDED.profile, updated_at=now()`;
    return json({id,friendCode});
   }
   if(method==="GET" && path==="/players") {
    const rows=await sql`SELECT p.player_uuid,p.display_name,p.profile, (pr.last_heartbeat_at > now()-interval '30 seconds') AS online FROM public.gc_players p LEFT JOIN public.gc_player_presence pr USING(player_uuid) ORDER BY p.created_at DESC LIMIT 500`;
    return json({players:rows.map(r=>publicPlayer(r,r.online))});
   }
   if(method==="GET" && path==="/players/random") {
    const limit=Math.max(1,Math.min(100,Number(u.searchParams.get("limit")||10)));
    const rows=await sql`SELECT p.player_uuid,p.display_name,p.profile, true AS online FROM public.gc_players p JOIN public.gc_player_presence pr USING(player_uuid) WHERE pr.last_heartbeat_at>now()-interval '30 seconds' ORDER BY random() LIMIT ${limit}`;
    return json({players:rows.map(r=>publicPlayer(r,true))});
   }
   if(method==="GET" && path.startsWith("/players/")) {
    const id=path.split("/")[2];
    const rows=await sql`SELECT p.player_uuid,p.display_name,p.profile,(pr.last_heartbeat_at>now()-interval '30 seconds') AS online FROM public.gc_players p LEFT JOIN public.gc_player_presence pr USING(player_uuid) WHERE p.player_uuid=${id}::uuid`;
    if(!rows.length)return fail("玩家不存在",404);
    return json({...publicPlayer(rows[0],rows[0].online),...rows[0].profile});
   }
   if(method==="GET" && path==="/rooms") {
    const rows=await sql`SELECT r.*,(rp.last_heartbeat_at>now()-interval '30 seconds') AS online FROM public.gc_rooms r LEFT JOIN public.gc_room_presence rp USING(room_id) WHERE r.is_public=true ORDER BY r.created_at DESC LIMIT 500`;
    return json({rooms:rows.filter(r=>r.online).map(r=>publicRoom(r,true))});
   }
   if(method==="GET" && path==="/rooms/random") {
    const limit=Math.max(1,Math.min(50,Number(u.searchParams.get("limit")||50)));
    const rows=await sql`SELECT r.* FROM public.gc_rooms r JOIN public.gc_room_presence rp USING(room_id) WHERE r.is_public=true AND rp.last_heartbeat_at>now()-interval '30 seconds' ORDER BY r.created_at DESC LIMIT ${limit}`;
    return json({rooms:rows.map(r=>publicRoom(r,true))});
   }
   if(method==="GET" && path.startsWith("/rooms/")) {
    const c=path.split("/")[2];
    const rows=await sql`SELECT r.* FROM public.gc_rooms r JOIN public.gc_room_presence rp USING(room_id) WHERE r.is_public=true AND r.room_data->>'code'=${c} AND rp.last_heartbeat_at>now()-interval '30 seconds' LIMIT 1`;
    if(!rows.length)return fail("房间不存在或已离线",404);
    return json(publicRoom(rows[0],true));
   }
   if(method==="GET" && path==="/friends") {
    const me=await user(sql,req.headers.get("x-user-token")); if(!me)return fail("身份验证失败",401);
    const rows=await sql`SELECT p.player_uuid,p.display_name,p.profile,(pr.last_heartbeat_at>now()-interval '30 seconds') AS online FROM public.gc_friends f JOIN public.gc_players p ON p.player_uuid=f.friend_uuid LEFT JOIN public.gc_player_presence pr ON pr.player_uuid=p.player_uuid WHERE f.player_uuid=${me.player_uuid} ORDER BY p.display_name`;
    const incoming=await sql`SELECT fr.request_id,p.player_uuid,p.display_name FROM public.gc_friend_requests fr JOIN public.gc_players p ON p.player_uuid=fr.sender_uuid WHERE fr.receiver_uuid=${me.player_uuid} AND fr.status='pending' ORDER BY fr.created_at`;
    return json({friendCode:me.profile?.friendCode||"",friends:rows.map(r=>({id:r.player_uuid,name:r.display_name,online:!!r.online,roomCode:"",avatarUrl:r.profile?.avatarUrl||""})),incoming:incoming.map(r=>({id:r.request_id,name:r.display_name})),invites:[]});
   }
   if(method==="GET" && path==="/players/search") {
    const me=await user(sql,req.headers.get("x-user-token")); if(!me)return fail("身份验证失败",401);
    const q=(u.searchParams.get("q")||"").trim().slice(0,64), mode=u.searchParams.get("mode")||"name";
    if(!q)return json({results:[]});
    const rows=mode==="code" ? await sql`SELECT player_uuid,display_name,profile FROM public.gc_players WHERE profile->>'friendCode'=upper(${q}) AND player_uuid<>${me.player_uuid} LIMIT 20` : await sql`SELECT player_uuid,display_name,profile FROM public.gc_players WHERE normalized_name LIKE '%'||lower(${q})||'%' AND player_uuid<>${me.player_uuid} ORDER BY display_name LIMIT 20`;
    return json({results:rows.map(r=>({id:r.player_uuid,name:r.display_name,friendCode:r.profile?.friendCode||"",avatarUrl:r.profile?.avatarUrl||""}))});
   }
   if(method==="POST" && path==="/friends/request") {
    const me=await user(sql,req.headers.get("x-user-token")); if(!me)return fail("身份验证失败",401);
    const b=await body(req), targetCode=String(b.friendCode||"").trim().toUpperCase();
    const targets=await sql`SELECT player_uuid FROM public.gc_players WHERE profile->>'friendCode'=${targetCode} LIMIT 1`;
    if(!targets.length)return fail("好友码不存在",404); const target=targets[0].player_uuid;
    if(target===me.player_uuid)return fail("不能添加自己为好友");
    const existing=await sql`SELECT 1 FROM public.gc_friends WHERE player_uuid=${me.player_uuid} AND friend_uuid=${target} UNION SELECT 1 FROM public.gc_friends WHERE player_uuid=${target} AND friend_uuid=${me.player_uuid} LIMIT 1`;
    if(existing.length)return fail("你们已经是好友");
    const reverse=await sql`SELECT request_id FROM public.gc_friend_requests WHERE sender_uuid=${target} AND receiver_uuid=${me.player_uuid} AND status='pending' LIMIT 1`;
    if(reverse.length) return fail("对方已向你发送好友申请，请在好友页处理");
    await sql`INSERT INTO public.gc_friend_requests(request_id,sender_uuid,receiver_uuid,status) VALUES(${crypto.randomUUID()}::uuid,${me.player_uuid},${target},'pending') ON CONFLICT DO NOTHING`;
    return json({ok:true},201);
   }
   if(method==="POST" && path==="/friends/respond") {
    const me=await user(sql,req.headers.get("x-user-token")); if(!me)return fail("身份验证失败",401);
    const b=await body(req), accept=!!b.accept;
    const rows=await sql`UPDATE public.gc_friend_requests SET status=${accept?'accepted':'declined'},updated_at=now() WHERE request_id=${String(b.requestId||"")}::uuid AND receiver_uuid=${me.player_uuid} AND status='pending' RETURNING sender_uuid`;
    if(!rows.length)return fail("好友申请不存在或已处理",404);
    if(accept) { const other=rows[0].sender_uuid; await sql`INSERT INTO public.gc_friends(player_uuid,friend_uuid) VALUES(${me.player_uuid},${other}),(${other},${me.player_uuid}) ON CONFLICT DO NOTHING`; }
    return json({ok:true});
   }
   if(method==="DELETE" && path.startsWith("/friends/")) {
    const me=await user(sql,req.headers.get("x-user-token")); if(!me)return fail("身份验证失败",401);
    const other=path.split("/")[2];
    await sql`DELETE FROM public.gc_friends WHERE (player_uuid=${me.player_uuid} AND friend_uuid=${other}::uuid) OR (player_uuid=${other}::uuid AND friend_uuid=${me.player_uuid})`;
    return json({ok:true});
   }
   if(method==="PATCH" && path==="/players/profile") {
    const me=await user(sql,req.headers.get("x-user-token")); if(!me)return fail("身份验证失败",401);
    const b=await body(req);
    await sql`UPDATE public.gc_players SET display_name=COALESCE(${b.name||null},display_name), profile=profile || ${JSON.stringify({...(b.avatarUrl?{avatarUrl:b.avatarUrl}:{})})}::jsonb, updated_at=now() WHERE player_uuid=${me.player_uuid}`;
    return json({ok:true});
   }
   if(method==="POST" && path==="/presence") {
    const me=await user(sql,req.headers.get("x-user-token")); if(!me)return fail("身份验证失败",401);
    const sid=crypto.randomUUID();
    await sql`INSERT INTO public.gc_player_presence(player_uuid,session_id,last_heartbeat_at) VALUES(${me.player_uuid},${sid}::uuid,now()) ON CONFLICT(player_uuid) DO UPDATE SET session_id=EXCLUDED.session_id,last_heartbeat_at=now()`;
    return json({ok:true});
   }
   if(method==="POST" && path==="/rooms") {
    const me=await user(sql,req.headers.get("x-user-token")); if(!me)return fail("身份验证失败",401);
    const b=await body(req), id=crypto.randomUUID(), c=code(6), sid=crypto.randomUUID(), hostToken=crypto.randomUUID()+crypto.randomUUID();
    const data={code:c,ownerName:me.display_name,ipv6:b.ipv6||"",ipv4:b.ipv4||"",port:b.port||25565,ipv6Port:b.ipv6Port||25565,ipv4Port:b.ipv4Port||25565,maxPlayers:b.maxPlayers||8,host_token_hash:await sha(hostToken)};
    await sql`INSERT INTO public.gc_rooms(room_id,host_uuid,room_data,room_name,is_public) VALUES(${id}::uuid,${me.player_uuid},${JSON.stringify(data)}::jsonb,${String(b.name||"Minecraft房间").slice(0,64)},true)`;
    await sql`INSERT INTO public.gc_room_presence(room_id,session_id,current_players,last_heartbeat_at) VALUES(${id}::uuid,${sid}::uuid,1,now())`;
    return json({code:c,name:b.name||"Minecraft房间",ipv6:data.ipv6,ipv4:data.ipv4,port:data.port,ipv6Port:data.ipv6Port,ipv4Port:data.ipv4Port,maxPlayers:data.maxPlayers,hostToken},201);
   }
   const roomBeat=path.match(/^\/rooms\/([A-Z2-9]{6,12})\/heartbeat$/);
   if(method==="POST" && roomBeat) {
    const b=await body(req), token=req.headers.get("x-host-token")||"";
    const rows=await sql`SELECT room_id,room_data FROM public.gc_rooms WHERE room_data->>'code'=${roomBeat[1]}`;
    if(!rows.length||rows[0].room_data.host_token_hash!==await sha(token))return fail("房主验证失败",403);
    const d={...rows[0].room_data,ipv6:b.ipv6||"",ipv4:b.ipv4||"",port:b.port||25565,ipv6Port:b.ipv6Port||25565,ipv4Port:b.ipv4Port||25565};
    await sql`UPDATE public.gc_rooms SET room_data=${JSON.stringify(d)}::jsonb,updated_at=now() WHERE room_id=${rows[0].room_id}`;
    await sql`UPDATE public.gc_room_presence SET last_heartbeat_at=now() WHERE room_id=${rows[0].room_id}`;
    return json({ok:true});
   }
   if(method==="DELETE" && path.startsWith("/rooms/")) {
    const c=path.split("/")[2], token=req.headers.get("x-host-token")||"";
    const rows=await sql`SELECT room_id,room_data FROM public.gc_rooms WHERE room_data->>'code'=${c}`;
    if(!rows.length)return json({ok:true});
    if(rows[0].room_data.host_token_hash!==await sha(token))return fail("房主验证失败",403);
    await sql`DELETE FROM public.gc_room_presence WHERE room_id=${rows[0].room_id}`;
    return json({ok:true});
   }
   return fail("接口不存在",404);
  } catch(e) { return fail(e?.message||"服务器内部错误",500); }
 }
};
